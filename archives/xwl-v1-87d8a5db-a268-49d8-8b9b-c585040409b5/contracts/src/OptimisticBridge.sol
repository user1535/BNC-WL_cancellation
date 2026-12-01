// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

/// @notice LOCAL-ONLY monitor-and-cancel prototype. Any uncancelled claim can mint
/// after the challenge period; the destination does not authenticate source burns.
contract OptimisticBridge {
    string public name;
    string public symbol;
    uint8 public constant decimals = 18;
    uint256 public totalSupply;
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    address public immutable owner;
    address public immutable canceller;
    bool public immutable nativeVault;
    uint256 public immutable challengePeriod;
    uint256 public immutable peerChain;
    address public peerBridge;
    uint256 public nonce;
    bool private redeemEntered;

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

    event Transfer(address indexed from, address indexed to, uint256 value);
    event Approval(address indexed owner, address indexed spender, uint256 value);
    event PeerBound(uint256 indexed chainId, address indexed bridge);
    event BridgeBurned(
        bytes32 indexed transferId,
        uint256 indexed nonce,
        address indexed sender,
        address recipient,
        uint256 amount,
        uint256 destinationChain,
        address destinationBridge
    );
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

    constructor(bool nativeVault_, address canceller_, uint256 challengePeriod_) {
        require(block.chainid == (nativeVault_ ? 31337 : 31338), "wrong local chain");
        require(canceller_ != address(0), "zero canceller");
        require(challengePeriod_ > 0, "zero challenge period");
        nativeVault = nativeVault_;
        owner = msg.sender;
        canceller = canceller_;
        challengePeriod = challengePeriod_;
        peerChain = nativeVault_ ? 31338 : 31337;
        name = nativeVault_ ? "Local Vault WL" : "Local Wrapped WL";
        symbol = nativeVault_ ? "xWL" : "wWL";
    }

    function bindPeer(address peer) external {
        require(msg.sender == owner, "owner only");
        require(peerBridge == address(0), "peer already bound");
        require(peer != address(0), "zero peer");
        peerBridge = peer;
        emit PeerBound(peerChain, peer);
    }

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

    function deposit() external payable {
        require(nativeVault, "vault only");
        require(msg.value > 0, "zero amount");
        _mint(msg.sender, msg.value);
    }

    /// @notice Local redemption never creates a source event eligible for a claim.
    function redeem(uint256 amount) external {
        require(nativeVault, "vault only");
        require(!redeemEntered, "redeem reentry");
        require(amount > 0, "zero amount");
        redeemEntered = true;
        _burn(msg.sender, amount);
        (bool sent,) = payable(msg.sender).call{value: amount}("");
        require(sent, "native payout failed");
        redeemEntered = false;
    }

    function bridgeBurn(uint256 amount, address recipient) external {
        require(peerBridge != address(0), "peer not bound");
        require(recipient != address(0), "zero recipient");
        require(amount > 0, "zero amount");
        _burn(msg.sender, amount);
        uint256 sourceNonce = ++nonce;
        bytes32 transferId = keccak256(abi.encode(block.chainid, address(this), sourceNonce));
        emit BridgeBurned(transferId, sourceNonce, msg.sender, recipient, amount, peerChain, peerBridge);
    }

    function computeTransferId(uint256 sourceNonce) public view returns (bytes32) {
        return keccak256(abi.encode(peerChain, peerBridge, sourceNonce));
    }

    function computeClaimId(uint256 sourceNonce, address recipient, uint256 amount) public view returns (bytes32) {
        return keccak256(abi.encode(computeTransferId(sourceNonce), recipient, amount));
    }

    /// @notice Intentionally accepts unverified claims. A trusted watcher must cancel
    /// every invalid variant before its executeAfter timestamp.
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
        Claim storage claim = claims[claimId];
        require(claim.status == PENDING, "claim not pending");
        require(block.timestamp >= claim.executeAfter, "challenge active");
        require(!consumed[claim.transferId], "transfer consumed");
        consumed[claim.transferId] = true;
        claim.status = EXECUTED;
        _mint(claim.recipient, claim.amount);
        emit ClaimExecuted(claimId, claim.transferId, claim.recipient, claim.amount);
    }

    function _transfer(address from, address to, uint256 amount) private {
        require(to != address(0), "zero recipient");
        require(balanceOf[from] >= amount, "insufficient balance");
        balanceOf[from] -= amount;
        balanceOf[to] += amount;
        emit Transfer(from, to, amount);
    }

    function _mint(address to, uint256 amount) private {
        totalSupply += amount;
        balanceOf[to] += amount;
        emit Transfer(address(0), to, amount);
    }

    function _burn(address from, uint256 amount) private {
        require(balanceOf[from] >= amount, "insufficient balance");
        balanceOf[from] -= amount;
        totalSupply -= amount;
        emit Transfer(from, address(0), amount);
    }
}
