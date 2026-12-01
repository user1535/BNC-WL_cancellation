// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;
import "../src/LockMintBridge.sol";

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
    receive() external payable {
        revert("rejected");
    }
}

contract ReenteringRecipient {
    NativeWLVault private immutable vault;
    bytes32 public reentryClaim;
    bool public attempted;
    bool public rejected;

    constructor(NativeWLVault v) {
        vault = v;
    }

    function setReentryClaim(bytes32 id) external {
        reentryClaim = id;
    }

    receive() external payable {
        attempted = true;
        (bool ok, bytes memory reason) = address(vault).call(abi.encodeCall(vault.executeClaim, (reentryClaim)));
        rejected = !ok && keccak256(reason) == keccak256(abi.encodeWithSignature("Error(string)", "execution reentry"));
    }
}

contract LockMintBridgeTest {
    Vm private constant vm = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));
    NativeWLVault private a;
    WrappedWL private b;
    address private constant ALICE = address(0xA11CE);
    address private constant BOB = address(0xB0B);
    address private constant WATCHER = address(0xCA11);
    uint256 private constant DELAY = 30;
    bytes32 private constant LOCK_TOPIC =
        keccak256("WLLocked(bytes32,uint256,address,address,uint256,uint256,address)");
    bytes32 private constant BURN_TOPIC =
        keccak256("WWLBurned(bytes32,uint256,address,address,uint256,uint256,address)");

    function setUp() public {
        vm.warp(1000);
        vm.chainId(31337);
        a = new NativeWLVault(WATCHER, DELAY);
        vm.chainId(31338);
        b = new WrappedWL(WATCHER, DELAY);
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

    function _lock(uint256 amount, address recipient) private {
        vm.chainId(31337);
        vm.prank(ALICE);
        a.lock{value: amount}(recipient);
    }

    function _mint(uint256 n, address recipient, uint256 amount) private returns (bytes32 id) {
        vm.chainId(31338);
        id = b.submitClaim(n, recipient, amount);
        vm.warp(_after(b, id));
        b.executeClaim(id);
    }

    function _after(ClaimQueue queue, bytes32 id) private view returns (uint256 t) {
        (,,,, t,) = queue.claims(id);
    }

    function _status(ClaimQueue queue, bytes32 id) private view returns (uint8 s) {
        (,,,,, s) = queue.claims(id);
    }

    function testInitializationEnforcesLocalChainsAndNonzeroParameters() public {
        vm.chainId(1);
        _expect("wrong local chain");
        new NativeWLVault(WATCHER, DELAY);
        vm.chainId(31337);
        _expect("wrong local chain");
        new WrappedWL(WATCHER, DELAY);
        _expect("zero canceller");
        new NativeWLVault(address(0), DELAY);
        _expect("zero challenge period");
        new NativeWLVault(WATCHER, 0);
    }

    function testBindingOwnerOnlyNonzeroAndOnce() public {
        vm.chainId(31337);
        NativeWLVault fresh = new NativeWLVault(WATCHER, DELAY);
        vm.prank(ALICE);
        _expect("owner only");
        fresh.bindPeer(address(b));
        _expect("zero peer");
        fresh.bindPeer(address(0));
        fresh.bindPeer(address(b));
        _expect("peer already bound");
        fresh.bindPeer(address(42));
        _eq(fresh.peerChain(), 31338);
        _eq(b.peerChain(), 31337);
        _eq(fresh.peerBridge(), address(b));
    }

    function testVaultHasNoTokenDepositOrRedemptionAPI() public {
        vm.chainId(31337);
        bytes[8] memory forbidden = [
            abi.encodeWithSignature("deposit()"),
            abi.encodeWithSignature("redeem(uint256)", 1),
            abi.encodeWithSignature("balanceOf(address)", ALICE),
            abi.encodeWithSignature("totalSupply()"),
            abi.encodeWithSignature("transfer(address,uint256)", BOB, 1),
            abi.encodeWithSignature("approve(address,uint256)", BOB, 1),
            abi.encodeWithSignature("name()"),
            abi.encodeWithSignature("symbol()")
        ];
        for (uint256 i; i < forbidden.length; ++i) {
            (bool ok,) = address(a).call(forbidden[i]);
            require(!ok, "unexpected vault token API");
        }
    }

    function testLockEventBindsSourceDestinationAndHoldsNative() public {
        vm.recordLogs();
        _lock(2 ether, BOB);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        _eq(logs.length, 1);
        _eq(logs[0].topics[0], LOCK_TOPIC);
        bytes32 expected = keccak256(abi.encode(uint256(31337), address(a), uint256(1)));
        _eq(logs[0].topics[1], expected);
        _eq(uint256(logs[0].topics[2]), 1);
        _eq(address(uint160(uint256(logs[0].topics[3]))), ALICE);
        (address recipient, uint256 amount, uint256 chain, address destination) =
            abi.decode(logs[0].data, (address, uint256, uint256, address));
        _eq(recipient, BOB);
        _eq(amount, 2 ether);
        _eq(chain, 31338);
        _eq(destination, address(b));
        _eq(b.computeTransferId(1), expected);
        _eq(a.nonce(), 1);
        _eq(a.totalLocked(), 2 ether);
        _eq(a.totalUnlocked(), 0);
        _eq(address(a).balance, 2 ether);
    }

    function testLockRequiresBoundPeerRecipientAndNativeAmount() public {
        vm.chainId(31337);
        NativeWLVault fresh = new NativeWLVault(WATCHER, DELAY);
        _expect("peer not bound");
        fresh.lock{value: 1}(ALICE);
        _expect("zero recipient");
        a.lock{value: 1}(address(0));
        _expect("zero amount");
        a.lock(ALICE);
        _eq(a.nonce(), 0);
        _eq(a.totalLocked(), 0);
    }

    function testFullRoundTripLocksMintsBurnsAndUnlocks() public {
        uint256 before = ALICE.balance;
        _lock(3 ether, ALICE);
        _mint(1, ALICE, 3 ether);
        _eq(b.totalSupply(), 3 ether);
        vm.prank(ALICE);
        b.burn(3 ether, ALICE);
        _eq(b.totalSupply(), 0);
        vm.chainId(31337);
        bytes32 id = a.submitClaim(1, ALICE, 3 ether);
        vm.warp(_after(a, id));
        vm.prank(BOB);
        a.executeClaim(id);
        _eq(ALICE.balance, before);
        _eq(address(a).balance, 0);
        _eq(a.totalLocked(), 3 ether);
        _eq(a.totalUnlocked(), 3 ether);
        _eq(a.nonce(), 1);
        _eq(b.nonce(), 1);
    }

    function testWrappedTransfersAndFiniteAllowance() public {
        _lock(5 ether, ALICE);
        _mint(1, ALICE, 5 ether);
        vm.prank(ALICE);
        require(b.transfer(BOB, 1 ether));
        vm.prank(ALICE);
        b.approve(BOB, 2 ether);
        vm.prank(BOB);
        b.transferFrom(ALICE, BOB, 2 ether);
        _eq(b.balanceOf(ALICE), 2 ether);
        _eq(b.balanceOf(BOB), 3 ether);
        _eq(b.allowance(ALICE, BOB), 0);
        _eq(b.totalSupply(), 5 ether);
    }

    function testInfiniteAllowanceAndTransferRollback() public {
        _mint(1, ALICE, 2 ether);
        vm.prank(ALICE);
        b.approve(BOB, type(uint256).max);
        vm.prank(BOB);
        b.transferFrom(ALICE, BOB, 1 ether);
        _eq(b.allowance(ALICE, BOB), type(uint256).max);
        vm.prank(ALICE);
        b.approve(BOB, 10 ether);
        vm.prank(BOB);
        _expect("insufficient balance");
        b.transferFrom(ALICE, BOB, 2 ether);
        _eq(b.allowance(ALICE, BOB), 10 ether);
        vm.prank(ALICE);
        _expect("zero recipient");
        b.transfer(address(0), 1);
    }

    function testBurnEventBindsSourceDestinationAndBurns() public {
        _mint(1, ALICE, 2 ether);
        vm.recordLogs();
        vm.prank(ALICE);
        b.burn(1 ether, BOB);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        _eq(logs.length, 2);
        Vm.Log memory eventLog = logs[1];
        _eq(eventLog.topics[0], BURN_TOPIC);
        bytes32 expected = keccak256(abi.encode(uint256(31338), address(b), uint256(1)));
        _eq(eventLog.topics[1], expected);
        _eq(uint256(eventLog.topics[2]), 1);
        _eq(address(uint160(uint256(eventLog.topics[3]))), ALICE);
        (address recipient, uint256 amount, uint256 chain, address destination) =
            abi.decode(eventLog.data, (address, uint256, uint256, address));
        _eq(recipient, BOB);
        _eq(amount, 1 ether);
        _eq(chain, 31337);
        _eq(destination, address(a));
        _eq(a.computeTransferId(1), expected);
        _eq(b.balanceOf(ALICE), 1 ether);
        _eq(b.totalSupply(), 1 ether);
    }

    function testBurnFailureDoesNotConsumeNonce() public {
        vm.chainId(31338);
        vm.prank(ALICE);
        _expect("insufficient balance");
        b.burn(1 ether, BOB);
        _eq(b.nonce(), 0);
        vm.prank(ALICE);
        _expect("zero recipient");
        b.burn(1, address(0));
        vm.prank(ALICE);
        _expect("zero amount");
        b.burn(0, ALICE);
    }

    function testClaimTimingRecipientAndReplayProtection() public {
        _lock(1 ether, ALICE);
        vm.chainId(31338);
        bytes32 id = b.submitClaim(1, ALICE, 1 ether);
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

    function testCancellationOnlyWatcherBeforeDeadline() public {
        vm.chainId(31338);
        bytes32 id = b.submitClaim(77, ALICE, 1 ether);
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
        _expect("claim exists");
        b.submitClaim(77, ALICE, 1 ether);
        _eq(b.totalSupply(), 0);
    }

    function testWatcherCanCensorValidClaimTrustLimitation() public {
        _lock(1 ether, ALICE);
        vm.chainId(31338);
        bytes32 id = b.submitClaim(1, ALICE, 1 ether);
        vm.prank(WATCHER);
        b.cancelClaim(id, bytes32("CENSORSHIP"));
        vm.warp(_after(b, id));
        _expect("claim not pending");
        b.executeClaim(id);
        _eq(address(a).balance, 1 ether);
        _eq(b.totalSupply(), 0);
    }

    function testExactDeadlineAllowsExecutionAndPreventsCancellation() public {
        vm.chainId(31338);
        bytes32 id = b.submitClaim(77, ALICE, 1 ether);
        vm.warp(_after(b, id));
        vm.prank(WATCHER);
        _expect("challenge expired");
        b.cancelClaim(id, bytes32("LATE"));
        b.executeClaim(id);
        _eq(b.totalSupply(), 1 ether);
    }

    function testAmountAndRecipientVariantsCannotConsumeTwice() public {
        vm.chainId(31338);
        bytes32 correct = b.submitClaim(1, ALICE, 1 ether);
        bytes32 amountVariant = b.submitClaim(1, ALICE, 2 ether);
        bytes32 recipientVariant = b.submitClaim(1, BOB, 1 ether);
        require(correct != amountVariant && correct != recipientVariant, "variant collision");
        _expect("claim exists");
        b.submitClaim(1, ALICE, 1 ether);
        vm.prank(WATCHER);
        b.cancelClaim(amountVariant, bytes32("AMOUNT"));
        vm.warp(_after(b, correct));
        b.executeClaim(correct);
        _expect("transfer consumed");
        b.executeClaim(recipientVariant);
        _expect("claim not pending");
        b.executeClaim(amountVariant);
        _eq(b.totalSupply(), 1 ether);
    }

    function testCancelledVariantDoesNotBlockCorrectedClaim() public {
        vm.chainId(31338);
        bytes32 bad = b.submitClaim(1, BOB, 2 ether);
        vm.prank(WATCHER);
        b.cancelClaim(bad, bytes32("MISMATCH"));
        bytes32 correct = b.submitClaim(1, ALICE, 1 ether);
        vm.warp(_after(b, correct));
        b.executeClaim(correct);
        _eq(b.balanceOf(ALICE), 1 ether);
        _eq(b.balanceOf(BOB), 0);
    }

    function testUnchallengedFakeLockMintsUnbackedTokens() public {
        _mint(999, BOB, 9 ether);
        _eq(a.totalLocked(), 0);
        _eq(address(a).balance, 0);
        _eq(b.balanceOf(BOB), 9 ether);
    }

    function testUnchallengedFakeBurnDrainsAvailableNativeTrustLimitation() public {
        _lock(4 ether, ALICE);
        vm.chainId(31337);
        bytes32 forged = a.submitClaim(999, BOB, 4 ether);
        vm.warp(_after(a, forged));
        uint256 before = BOB.balance;
        a.executeClaim(forged);
        _eq(BOB.balance, before + 4 ether);
        _eq(address(a).balance, 0);
        _eq(a.totalUnlocked(), 4 ether);
        _eq(b.totalSupply(), 0);
    }

    function testInsufficientVaultBalanceRollsBackExecution() public {
        _lock(1 ether, ALICE);
        vm.chainId(31337);
        bytes32 id = a.submitClaim(999, BOB, 2 ether);
        vm.warp(_after(a, id));
        _expect("insufficient vault balance");
        a.executeClaim(id);
        _eq(_status(a, id), 1);
        require(!a.consumed(a.computeTransferId(999)), "failed payout consumed");
        _eq(a.totalUnlocked(), 0);
        _eq(address(a).balance, 1 ether);
    }

    function testRejectedPayoutRestoresStatusAccountingAndGuard() public {
        _lock(2 ether, ALICE);
        vm.chainId(31337);
        RejectingRecipient recipient = new RejectingRecipient();
        bytes32 id = a.submitClaim(1, address(recipient), 1 ether);
        vm.warp(_after(a, id));
        _expect("native payout failed");
        a.executeClaim(id);
        _eq(_status(a, id), 1);
        require(!a.consumed(a.computeTransferId(1)), "failed payout consumed");
        _eq(a.totalUnlocked(), 0);
        _eq(address(a).balance, 2 ether);
        bytes32 other = a.submitClaim(2, BOB, 1 ether);
        vm.warp(_after(a, other));
        a.executeClaim(other);
        _eq(a.totalUnlocked(), 1 ether);
    }

    function testPayoutReentryCannotExecuteDifferentReadyClaim() public {
        _lock(2 ether, ALICE);
        vm.chainId(31337);
        ReenteringRecipient recipient = new ReenteringRecipient(a);
        bytes32 first = a.submitClaim(1, address(recipient), 1 ether);
        bytes32 second = a.submitClaim(2, address(recipient), 1 ether);
        recipient.setReentryClaim(second);
        vm.warp(_after(a, second));
        a.executeClaim(first);
        require(recipient.attempted() && recipient.rejected(), "reentry not rejected");
        _eq(_status(a, second), 1);
        require(!a.consumed(a.computeTransferId(2)), "reentry consumed");
        _eq(a.totalUnlocked(), 1 ether);
        _eq(address(a).balance, 1 ether);
        _eq(address(recipient).balance, 1 ether);
    }

    function testWatcherCannotDirectlyMintBurnOrTransferUserTokens() public {
        _mint(1, ALICE, 2 ether);
        vm.prank(WATCHER);
        (bool mintOk,) = address(b).call(abi.encodeWithSignature("mint(address,uint256)", WATCHER, 1 ether));
        require(!mintOk, "privileged mint exists");
        vm.prank(WATCHER);
        _expect("insufficient balance");
        b.burn(1 ether, WATCHER);
        vm.prank(WATCHER);
        _expect("insufficient allowance");
        b.transferFrom(ALICE, WATCHER, 1 ether);
        _eq(b.balanceOf(ALICE), 2 ether);
        _eq(b.balanceOf(WATCHER), 0);
    }

    function testEmptyAndUnknownClaimsRejected() public {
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
