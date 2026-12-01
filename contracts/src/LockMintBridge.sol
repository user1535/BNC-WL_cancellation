// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

/// @notice LOCAL-ONLY optimistic claim queue. The destination does not authenticate
/// source events. A trusted watcher must cancel every invalid claim in time.
abstract contract ClaimQueue {
    address public immutable owner;
    address public immutable canceller;
    uint256 public immutable challengePeriod;
    uint256 public immutable peerChain;
    address public peerBridge;
    uint256 public nonce;
    bool private executionEntered;

    uint8 public constant PENDING = 1;
    uint8 public constant CANCELLED = 2;
    uint8 public constant EXECUTED = 3;

    struct Claim {
        bytes32 transferId;
        uint256 sourceNonce;
        address recipient;
        uint256 amount;
        uint256 executeAfter;
        uint8 status;
    }
    mapping(bytes32 => Claim) public claims;
    mapping(bytes32 => bool) public consumed;

    event PeerBound(uint256 indexed chainId, address indexed bridge);
    event ClaimSubmitted(
        bytes32 indexed claimId,
        bytes32 indexed transferId,
        address indexed submitter,
        uint256 sourceNonce,
        address recipient,
        uint256 amount,
        uint256 executeAfter
    );
    event ClaimCancelled(bytes32 indexed claimId, bytes32 reason);
    event ClaimExecuted(bytes32 indexed claimId, bytes32 indexed transferId, address indexed recipient, uint256 amount);

    constructor(address canceller_, uint256 challengePeriod_, uint256 localChain_, uint256 peerChain_) {
        require(block.chainid == localChain_, "wrong local chain");
        require(canceller_ != address(0), "zero canceller");
        require(challengePeriod_ > 0, "zero challenge period");
        owner = msg.sender;
        canceller = canceller_;
        challengePeriod = challengePeriod_;
        peerChain = peerChain_;
    }

    function bindPeer(address peer) external {
        require(msg.sender == owner, "owner only");
        require(peerBridge == address(0), "peer already bound");
        require(peer != address(0), "zero peer");
        peerBridge = peer;
        emit PeerBound(peerChain, peer);
    }

    function computeTransferId(uint256 sourceNonce) public view returns (bytes32) {
        return keccak256(abi.encode(peerChain, peerBridge, sourceNonce));
    }

    function computeClaimId(uint256 sourceNonce, address recipient, uint256 amount) public view returns (bytes32) {
        return keccak256(abi.encode(computeTransferId(sourceNonce), recipient, amount));
    }

    /// @notice Anyone may submit, including fabricated claims. Every invalid variant
    /// must be cancelled; neither this function nor execution verifies source events.
    function submitClaim(uint256 sourceNonce, address recipient, uint256 amount) external returns (bytes32 claimId) {
        require(peerBridge != address(0), "peer not bound");
        require(sourceNonce > 0, "zero source nonce");
        require(recipient != address(0), "zero recipient");
        require(amount > 0, "zero amount");
        bytes32 transferId = computeTransferId(sourceNonce);
        require(!consumed[transferId], "transfer consumed");
        claimId = computeClaimId(sourceNonce, recipient, amount);
        require(claims[claimId].status == 0, "claim exists");
        uint256 executeAfter = block.timestamp + challengePeriod;
        claims[claimId] = Claim(transferId, sourceNonce, recipient, amount, executeAfter, PENDING);
        emit ClaimSubmitted(claimId, transferId, msg.sender, sourceNonce, recipient, amount, executeAfter);
    }

    function cancelClaim(bytes32 claimId, bytes32 reason) external {
        require(msg.sender == canceller, "canceller only");
        Claim storage claim = claims[claimId];
        require(claim.status == PENDING, "claim not pending");
        require(block.timestamp < claim.executeAfter, "challenge expired");
        claim.status = CANCELLED;
        emit ClaimCancelled(claimId, reason);
    }

    function executeClaim(bytes32 claimId) external {
        require(!executionEntered, "execution reentry");
        Claim storage claim = claims[claimId];
        require(claim.status == PENDING, "claim not pending");
        require(block.timestamp >= claim.executeAfter, "challenge active");
        require(!consumed[claim.transferId], "transfer consumed");
        executionEntered = true;
        consumed[claim.transferId] = true;
        claim.status = EXECUTED;
        _executeClaim(claimId, claim.recipient, claim.amount);
        emit ClaimExecuted(claimId, claim.transferId, claim.recipient, claim.amount);
        executionEntered = false;
    }

    function _nextTransferId(address recipient, uint256 amount)
        internal
        returns (bytes32 transferId, uint256 sourceNonce)
    {
        require(peerBridge != address(0), "peer not bound");
        require(recipient != address(0), "zero recipient");
        require(amount > 0, "zero amount");
        sourceNonce = ++nonce;
        transferId = keccak256(abi.encode(block.chainid, address(this), sourceNonce));
    }

    function _executeClaim(bytes32 claimId, address recipient, uint256 amount) internal virtual;
}

/// @notice Chain A holds native WL directly; it has no token or local redemption API.
contract NativeWLVault is ClaimQueue {
    uint256 public totalLocked;
    uint256 public totalUnlocked;

    event WLLocked(
        bytes32 indexed transferId,
        uint256 indexed nonce,
        address indexed sender,
        address recipient,
        uint256 amount,
        uint256 destinationChain,
        address destinationBridge
    );
    event WLUnlocked(bytes32 indexed claimId, address indexed recipient, uint256 amount);

    constructor(address canceller_, uint256 challengePeriod_) ClaimQueue(canceller_, challengePeriod_, 31337, 31338) {}

    function lock(address recipient) external payable {
        (bytes32 transferId, uint256 sourceNonce) = _nextTransferId(recipient, msg.value);
        totalLocked += msg.value;
        emit WLLocked(transferId, sourceNonce, msg.sender, recipient, msg.value, peerChain, peerBridge);
    }

    function _executeClaim(bytes32 claimId, address recipient, uint256 amount) internal override {
        require(address(this).balance >= amount, "insufficient vault balance");
        totalUnlocked += amount;
        (bool sent,) = payable(recipient).call{value: amount}("");
        require(sent, "native payout failed");
        emit WLUnlocked(claimId, recipient, amount);
    }
}

/// @notice Chain B ERC20 wWL, minted on claims and burned to request native unlocking.
contract WrappedWL is ClaimQueue {
    string public constant name = "Wrapped WL";
    string public constant symbol = "wWL";
    uint8 public constant decimals = 18;
    uint256 public totalSupply;
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    event Transfer(address indexed from, address indexed to, uint256 value);
    event Approval(address indexed owner, address indexed spender, uint256 value);
    event WWLBurned(
        bytes32 indexed transferId,
        uint256 indexed nonce,
        address indexed sender,
        address recipient,
        uint256 amount,
        uint256 destinationChain,
        address destinationBridge
    );
    event WWLMinted(bytes32 indexed claimId, address indexed recipient, uint256 amount);

    constructor(address canceller_, uint256 challengePeriod_) ClaimQueue(canceller_, challengePeriod_, 31338, 31337) {}

    function transfer(address to, uint256 amount) external returns (bool) {
        _transfer(msg.sender, to, amount);
        return true;
    }

    function approve(address spender, uint256 amount) external returns (bool) {
        require(spender != address(0), "zero spender");
        allowance[msg.sender][spender] = amount;
        emit Approval(msg.sender, spender, amount);
        return true;
    }

    function transferFrom(address from, address to, uint256 amount) external returns (bool) {
        uint256 permitted = allowance[from][msg.sender];
        if (permitted != type(uint256).max) {
            require(permitted >= amount, "insufficient allowance");
            allowance[from][msg.sender] = permitted - amount;
            emit Approval(from, msg.sender, permitted - amount);
        }
        _transfer(from, to, amount);
        return true;
    }

    function burn(uint256 amount, address recipient) external {
        (bytes32 transferId, uint256 sourceNonce) = _nextTransferId(recipient, amount);
        require(balanceOf[msg.sender] >= amount, "insufficient balance");
        balanceOf[msg.sender] -= amount;
        totalSupply -= amount;
        emit Transfer(msg.sender, address(0), amount);
        emit WWLBurned(transferId, sourceNonce, msg.sender, recipient, amount, peerChain, peerBridge);
    }

    function _executeClaim(bytes32 claimId, address recipient, uint256 amount) internal override {
        totalSupply += amount;
        balanceOf[recipient] += amount;
        emit Transfer(address(0), recipient, amount);
        emit WWLMinted(claimId, recipient, amount);
    }

    function _transfer(address from, address to, uint256 amount) private {
        require(to != address(0), "zero recipient");
        require(balanceOf[from] >= amount, "insufficient balance");
        balanceOf[from] -= amount;
        balanceOf[to] += amount;
        emit Transfer(from, to, amount);
    }
}
