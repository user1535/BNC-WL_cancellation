// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import "../src/OptimisticBridge.sol";

interface Vm {
    struct Log {
        bytes32[] topics;
        bytes data;
        address emitter;
    }
    function chainId(uint256) external;
    function deal(address, uint256) external;
    function prank(address) external;
    function warp(uint256) external;
    function expectRevert(bytes calldata) external;
    function recordLogs() external;
    function getRecordedLogs() external returns (Log[] memory);
}

contract RejectingRecipient {
    OptimisticBridge private immutable bridge;

    constructor(OptimisticBridge bridge_) {
        bridge = bridge_;
    }

    function deposit() external payable {
        bridge.deposit{value: msg.value}();
    }

    function redeem(uint256 amount) external {
        bridge.redeem(amount);
    }

    receive() external payable {
        revert("no native accepted");
    }
}

contract ReenteringRecipient {
    OptimisticBridge private immutable bridge;
    bool public attempted;
    bool public reentryRejected;

    constructor(OptimisticBridge bridge_) {
        bridge = bridge_;
    }

    function deposit() external payable {
        bridge.deposit{value: msg.value}();
    }

    function redeem(uint256 amount) external {
        bridge.redeem(amount);
    }

    receive() external payable {
        attempted = true;
        (bool ok,) = address(bridge).call(abi.encodeCall(bridge.redeem, (1 ether)));
        reentryRejected = !ok;
    }
}

contract OptimisticBridgeTest {
    Vm private constant vm = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));
    OptimisticBridge private a;
    OptimisticBridge private b;
    address private constant ALICE = address(0xA11CE);
    address private constant BOB = address(0xB0B);
    address private constant WATCHER = address(0xCA11);
    uint256 private constant DELAY = 30;
    bytes32 private constant BURN_TOPIC =
        keccak256("BridgeBurned(bytes32,uint256,address,address,uint256,uint256,address)");

    function setUp() public {
        vm.warp(1_000);
        vm.chainId(31337);
        a = new OptimisticBridge(true, WATCHER, DELAY);
        vm.chainId(31338);
        b = new OptimisticBridge(false, WATCHER, DELAY);
        a.bindPeer(address(b));
        b.bindPeer(address(a));
        vm.deal(ALICE, 100 ether);
        vm.deal(address(this), 100 ether);
    }

    function _expect(string memory reason) private {
        vm.expectRevert(abi.encodeWithSignature("Error(string)", reason));
    }

    function _eq(uint256 x, uint256 y) private pure {
        require(x == y, "uint mismatch");
    }

    function _eq(bytes32 x, bytes32 y) private pure {
        require(x == y, "bytes mismatch");
    }

    function _eq(address x, address y) private pure {
        require(x == y, "address mismatch");
    }

    function _deposit(uint256 amount) private {
        vm.chainId(31337);
        vm.prank(ALICE);
        a.deposit{value: amount}();
    }

    function _burnA(uint256 amount) private {
        vm.chainId(31337);
        vm.prank(ALICE);
        a.bridgeBurn(amount, ALICE);
    }

    function _claimB(uint256 sourceNonce, address recipient, uint256 amount) private returns (bytes32) {
        vm.chainId(31338);
        return b.submitClaim(sourceNonce, recipient, amount);
    }

    function _after(OptimisticBridge bridge, bytes32 id) private view returns (uint256 executeAfter) {
        (,,,, executeAfter,) = bridge.claims(id);
    }

    function _status(OptimisticBridge bridge, bytes32 id) private view returns (uint8 status) {
        (,,,,, status) = bridge.claims(id);
    }

    function testConstructorEnforcesLocalRolesAndNonzeroParameters() public {
        vm.chainId(1);
        _expect("wrong local chain");
        new OptimisticBridge(true, WATCHER, DELAY);
        vm.chainId(31337);
        _expect("wrong local chain");
        new OptimisticBridge(false, WATCHER, DELAY);
        _expect("zero canceller");
        new OptimisticBridge(true, address(0), DELAY);
        _expect("zero challenge period");
        new OptimisticBridge(true, WATCHER, 0);
    }

    function testPeerBindingOwnerOnlyAndImmutableAfterBinding() public {
        vm.chainId(31337);
        OptimisticBridge unbound = new OptimisticBridge(true, WATCHER, DELAY);
        vm.prank(ALICE);
        _expect("owner only");
        unbound.bindPeer(address(b));
        _expect("zero peer");
        unbound.bindPeer(address(0));
        unbound.bindPeer(address(b));
        _expect("peer already bound");
        unbound.bindPeer(address(42));
        _eq(unbound.peerChain(), 31338);
        _eq(unbound.peerBridge(), address(b));
    }

    function testDepositTransfersAllowanceAndRedemptionStayOneToOne() public {
        _deposit(5 ether);
        _eq(a.totalSupply(), 5 ether);
        _eq(address(a).balance, 5 ether);
        vm.prank(ALICE);
        require(a.transfer(BOB, 1 ether));
        vm.prank(ALICE);
        a.approve(BOB, 2 ether);
        vm.prank(BOB);
        a.transferFrom(ALICE, BOB, 2 ether);
        _eq(a.balanceOf(ALICE), 2 ether);
        _eq(a.balanceOf(BOB), 3 ether);
        _eq(a.allowance(ALICE, BOB), 0);
        uint256 nativeBefore = ALICE.balance;
        vm.prank(ALICE);
        a.redeem(2 ether);
        _eq(ALICE.balance, nativeBefore + 2 ether);
        _eq(a.totalSupply(), 3 ether);
        _eq(address(a).balance, 3 ether);
    }

    function testInfiniteAllowanceAndFailedTransferRollBackAllowance() public {
        _deposit(2 ether);
        vm.prank(ALICE);
        a.approve(BOB, type(uint256).max);
        vm.prank(BOB);
        a.transferFrom(ALICE, BOB, 1 ether);
        _eq(a.allowance(ALICE, BOB), type(uint256).max);
        vm.prank(ALICE);
        a.approve(BOB, 10 ether);
        vm.prank(BOB);
        _expect("insufficient balance");
        a.transferFrom(ALICE, BOB, 2 ether);
        _eq(a.allowance(ALICE, BOB), 10 ether);
        vm.prank(ALICE);
        _expect("zero recipient");
        a.transfer(address(0), 1);
    }

    function testWrappedSideCannotDepositOrRedeemNative() public {
        vm.chainId(31338);
        _expect("vault only");
        b.deposit{value: 1 ether}();
        _expect("vault only");
        b.redeem(1 ether);
    }

    function testBurnEventBindsSourceDestinationRecipientAndNonce() public {
        _deposit(2 ether);
        vm.recordLogs();
        _burnA(1 ether);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        _eq(logs.length, 2);
        Vm.Log memory burn = logs[1];
        _eq(burn.emitter, address(a));
        _eq(burn.topics[0], BURN_TOPIC);
        bytes32 expected = keccak256(abi.encode(uint256(31337), address(a), uint256(1)));
        _eq(burn.topics[1], expected);
        _eq(uint256(burn.topics[2]), 1);
        _eq(address(uint160(uint256(burn.topics[3]))), ALICE);
        (address recipient, uint256 amount, uint256 chain, address bridge) =
            abi.decode(burn.data, (address, uint256, uint256, address));
        _eq(recipient, ALICE);
        _eq(amount, 1 ether);
        _eq(chain, 31338);
        _eq(bridge, address(b));
        _eq(b.computeTransferId(1), expected);
        _eq(a.nonce(), 1);
        _eq(a.totalSupply(), 1 ether);
        _eq(address(a).balance, 2 ether);
    }

    function testRedemptionNeverEmitsBridgeBurnOrAdvancesNonce() public {
        _deposit(2 ether);
        vm.recordLogs();
        vm.prank(ALICE);
        a.redeem(1 ether);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        for (uint256 i; i < logs.length; ++i) {
            require(logs[i].topics[0] != BURN_TOPIC, "redemption authorized bridge");
        }
        _eq(a.nonce(), 0);
    }

    function testValidClaimWaitsThenMintsStoredRecipientPermissionlessly() public {
        _deposit(1 ether);
        _burnA(1 ether);
        bytes32 id = _claimB(1, ALICE, 1 ether);
        _eq(id, keccak256(abi.encode(b.computeTransferId(1), ALICE, uint256(1 ether))));
        _expect("challenge active");
        b.executeClaim(id);
        vm.warp(_after(b, id));
        vm.prank(BOB);
        b.executeClaim(id);
        _eq(b.balanceOf(ALICE), 1 ether);
        _eq(b.balanceOf(BOB), 0);
        _eq(_status(b, id), 3);
        require(b.consumed(b.computeTransferId(1)), "not consumed");
        _expect("claim not pending");
        b.executeClaim(id);
        _expect("transfer consumed");
        b.submitClaim(1, BOB, 2 ether);
    }

    function testCancellerOnlyBeforeDeadlineAndCancelledClaimCannotExecute() public {
        bytes32 id = _claimB(77, ALICE, 1 ether);
        vm.prank(ALICE);
        _expect("canceller only");
        b.cancelClaim(id, bytes32("INVALID"));
        vm.warp(_after(b, id) - 1);
        vm.prank(WATCHER);
        b.cancelClaim(id, bytes32("INVALID"));
        _eq(_status(b, id), 2);
        vm.warp(block.timestamp + 1);
        _expect("claim not pending");
        b.executeClaim(id);
        _eq(b.totalSupply(), 0);
        _expect("claim exists");
        b.submitClaim(77, ALICE, 1 ether);
    }

    function testExactDeadlineAllowsExecutionAndPreventsCancellation() public {
        bytes32 id = _claimB(77, ALICE, 1 ether);
        vm.warp(_after(b, id));
        vm.prank(WATCHER);
        _expect("challenge expired");
        b.cancelClaim(id, bytes32("LATE"));
        b.executeClaim(id);
        _eq(b.totalSupply(), 1 ether);
    }

    function testDistinctAmountOrRecipientVariantsCannotConsumeTwice() public {
        _deposit(1 ether);
        _burnA(1 ether);
        bytes32 correct = _claimB(1, ALICE, 1 ether);
        bytes32 changedAmount = _claimB(1, ALICE, 2 ether);
        bytes32 changedRecipient = _claimB(1, BOB, 1 ether);
        require(correct != changedAmount && correct != changedRecipient, "variant id collision");
        _expect("claim exists");
        b.submitClaim(1, ALICE, 1 ether);
        vm.prank(WATCHER);
        b.cancelClaim(changedAmount, bytes32("AMOUNT"));
        vm.warp(_after(b, correct));
        b.executeClaim(correct);
        _expect("transfer consumed");
        b.executeClaim(changedRecipient);
        _expect("claim not pending");
        b.executeClaim(changedAmount);
        _eq(b.totalSupply(), 1 ether);
    }

    function testCancellingOneVariantDoesNotCancelCorrectedClaim() public {
        bytes32 invalid = _claimB(1, BOB, 2 ether);
        vm.prank(WATCHER);
        b.cancelClaim(invalid, bytes32("MISMATCH"));
        bytes32 corrected = _claimB(1, ALICE, 1 ether);
        vm.warp(_after(b, corrected));
        b.executeClaim(corrected);
        _eq(b.balanceOf(ALICE), 1 ether);
        _eq(b.balanceOf(BOB), 0);
    }

    function testUnchallengedFabricatedClaimIntentionallyExecutes() public {
        // This documents the trust assumption, not a cryptographic source proof.
        // No native deposit or source burn exists for nonce 999.
        bytes32 forged = _claimB(999, BOB, 9 ether);
        vm.warp(_after(b, forged));
        b.executeClaim(forged);
        _eq(a.totalSupply(), 0);
        _eq(address(a).balance, 0);
        _eq(b.balanceOf(BOB), 9 ether);
    }

    function testRoundTripReturnsNativeCollateralAndSupplyToZero() public {
        uint256 originalNative = ALICE.balance;
        _deposit(3 ether);
        _burnA(1 ether);
        bytes32 outbound = _claimB(1, ALICE, 1 ether);
        vm.warp(_after(b, outbound));
        b.executeClaim(outbound);
        vm.prank(ALICE);
        b.bridgeBurn(1 ether, ALICE);
        vm.chainId(31337);
        bytes32 inbound = a.submitClaim(1, ALICE, 1 ether);
        vm.warp(_after(a, inbound));
        a.executeClaim(inbound);
        vm.prank(ALICE);
        a.redeem(3 ether);
        _eq(ALICE.balance, originalNative);
        _eq(address(a).balance, 0);
        _eq(a.totalSupply(), 0);
        _eq(b.totalSupply(), 0);
    }

    function testRejectedPayoutRestoresBurnAndCollateral() public {
        vm.chainId(31337);
        RejectingRecipient receiver = new RejectingRecipient(a);
        receiver.deposit{value: 2 ether}();
        _expect("native payout failed");
        receiver.redeem(1 ether);
        _eq(a.balanceOf(address(receiver)), 2 ether);
        _eq(a.totalSupply(), 2 ether);
        _eq(address(a).balance, 2 ether);
    }

    function testPayoutReentryCannotRedeemAgain() public {
        vm.chainId(31337);
        ReenteringRecipient receiver = new ReenteringRecipient(a);
        receiver.deposit{value: 2 ether}();
        receiver.redeem(1 ether);
        require(receiver.attempted() && receiver.reentryRejected(), "reentry not rejected");
        _eq(a.balanceOf(address(receiver)), 1 ether);
        _eq(address(a).balance, 1 ether);
        _eq(address(receiver).balance, 1 ether);
    }

    function testCancellerHasNoPrivilegedMintBurnOrUserTransfer() public {
        _deposit(2 ether);
        vm.prank(WATCHER);
        (bool mintOk,) = address(a).call(abi.encodeWithSignature("mint(address,uint256)", WATCHER, 1 ether));
        require(!mintOk, "privileged mint exists");
        vm.prank(WATCHER);
        (bool burnOk,) = address(a).call(abi.encodeWithSignature("burn(address,uint256)", ALICE, 1 ether));
        require(!burnOk, "privileged burn exists");
        vm.prank(WATCHER);
        _expect("insufficient allowance");
        a.transferFrom(ALICE, WATCHER, 1 ether);
        _eq(a.balanceOf(ALICE), 2 ether);
        _eq(a.balanceOf(WATCHER), 0);
    }

    function testRejectsEmptyClaimsAndUnknownClaimActions() public {
        vm.chainId(31338);
        _expect("zero source nonce");
        b.submitClaim(0, ALICE, 1);
        _expect("zero recipient");
        b.submitClaim(1, address(0), 1);
        _expect("zero amount");
        b.submitClaim(1, ALICE, 0);
        _expect("claim not pending");
        b.executeClaim(bytes32(uint256(42)));
        vm.prank(WATCHER);
        _expect("claim not pending");
        b.cancelClaim(bytes32(uint256(42)), bytes32(0));
    }
}
