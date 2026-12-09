const { expect } = require("chai");
const { ethers, artifacts } = require("hardhat");

const NATIVE_CONFIG = "tuple(uint256 poolShares,int24 expectedStartTick,uint256 curveId,uint24 buyFeePips,uint24 sellFeePips,uint16 holdersBps,uint16 autoLpBps,uint256 devBuyMinOut,bytes32 expectedTermsHash,address expectedToken,bytes32 operatorPayeesHash,tuple(bytes32 nonce,uint256 deadline,bytes signature) authorization,tuple(uint256 priceUsdE18,uint64 observedAt,uint64 expiresAt,bytes signature) priceAttestation)";
const coder = ethers.AbiCoder.defaultAbiCoder();
const e = ethers.parseEther;

describe("FusionBankrAdapter — native inventory and ledger integration", function () {
  async function fixture({ wrapped = false } = {}) {
    const [factory, stranger] = await ethers.getSigners();
    const ledger = await (await ethers.getContractFactory("BankrMockLedger")).deploy();
    const native = await (await ethers.getContractFactory("BankrMockNativeFactory")).deploy(ledger.target);
    const adapter = await (await ethers.getContractFactory("FusionBankrAdapter")).deploy(factory.address, native.target, 7);
    const vault = await (await ethers.getContractFactory("BankrMockVault")).deploy();
    const quote = await (await ethers.getContractFactory(wrapped ? "BankrMockWeth" : "BankrMockToken")).deploy();
    if (wrapped) await native.setWeth(quote.target);
    await vault.prepare(ledger.target, adapter.target);
    const salt = ethers.id("fusion-bankr-test");
    const expectedToken = await native.predict(ethers.keccak256(coder.encode(["address", "bytes32"], [vault.target, salt])));
    const data = {
      poolShares: e("10"), expectedStartTick: -80000, curveId: 0,
      buyFeePips: 10000, sellFeePips: 10000, holdersBps: 0, autoLpBps: 0, devBuyMinOut: e("1"),
      expectedTermsHash: ethers.id("resolved terms"), expectedToken,
      operatorPayeesHash: ethers.id("empty operator payees"),
      authorization: { nonce: ethers.ZeroHash, deadline: 0, signature: "0x" },
      priceAttestation: { priceUsdE18: 0, observedAt: 0, expiresAt: 0, signature: "0x" },
    };
    const config = {
      name: "Fusion Test", symbol: "FUST", metadataURI: "ipfs://fusion-test", salt,
      maxSupply: e("100"), seedShares: e("20"), minCreatorShares: e("11"),
      quoteBudget: e("2"), deadline: (await ethers.provider.getBlock("latest")).timestamp + 3600,
      protocolData: coder.encode([NATIVE_CONFIG], [data]),
    };
    if (wrapped) await quote.deposit({ value: e("10") });
    else await quote.mint(factory.address, e("10"));
    await quote.approve(adapter.target, config.quoteBudget);
    await native.configure(e("1"), 10000, false, false);
    return { factory, stranger, ledger, native, adapter, vault, quote, data, config, expectedToken };
  }

  function encoded(config, data) {
    return { ...config, protocolData: coder.encode([NATIVE_CONFIG], [data]) };
  }

  it("uses selectors from the published verified Bankr ABI, including a void escrow release", async function () {
    const f = new ethers.Interface((await artifacts.readArtifact("IBankrNativeFactory")).abi);
    const l = new ethers.Interface((await artifacts.readArtifact("IBankrNativeLedger")).abi);
    const v = new ethers.Interface((await artifacts.readArtifact("IBankrNativeVestingEscrow")).abi);
    expect(f.getFunction("launch").selector).to.equal("0x3dea0225");
    expect(f.getFunction("computeTokenAddress").selector).to.equal("0x199db4c4");
    expect(l.getFunction("setClaimRestricted").selector).to.equal("0x4cdccbef");
    expect(l.getFunction("setClaimOperator").selector).to.equal("0x020a7515");
    expect(l.getFunction("settle").selector).to.equal("0x10826694");
    expect(l.getFunction("withdrawFor").selector).to.equal("0xf745e7a9");
    expect(v.getFunction("release").outputs.length).to.equal(0);
  });

  it("binds all nonpool supply and creator fees to the vault, with no cap, vest, metadata admin, or takeover", async function () {
    const { adapter, vault, quote, native, ledger, config, expectedToken, data } = await fixture();
    const p = await adapter.buildParams(vault.target, quote.target, config);
    expect(p.totalSupply).to.equal(config.maxSupply);
    expect(p.salt).to.equal(ethers.keccak256(coder.encode(["address", "bytes32"], [vault.target, config.salt])));
    expect(p.metadataAdmin).to.equal(ethers.ZeroAddress);
    expect(p.feeRecipients.length).to.equal(1);
    expect(p.feeRecipients[0].recipient).to.equal(vault.target);
    expect(p.feeRecipients[0].shareBps).to.equal(10000);
    expect(p.allowOpenCodeFeeRecipients).to.equal(false);
    expect(p.vestBps).to.equal(0);
    expect(p.vestingRecipient).to.equal(vault.target);
    expect(p.allowCodeVestingRecipient).to.equal(true);
    expect(p.extraAllocations[0].recipient).to.equal(vault.target);
    expect(p.extraAllocations[0].amount).to.equal(e("90"));
    expect(p.extraAllocations[0].cliff).to.equal(0);
    expect(p.extraAllocations[0].duration).to.equal(0);
    expect(p.extraAllocations[0][4]).to.equal(false);
    expect(p.launchpadId).to.equal(7);
    expect(p.maxOperatorShareBps).to.equal(0);
    expect(p.extension.ext).to.equal(ethers.ZeroAddress);
    expect(p.startTime).to.equal(0);
    const words = coder.decode(["uint256[19]"], p.options)[0];
    expect(words[0]).to.equal(1); // OPT_CAP; both cap fields are zero.
    expect(words[1]).to.equal(0);
    expect(words[2]).to.equal(0);
    expect(words[17]).to.equal(BigInt(data.expectedTermsHash));
    expect(words[18]).to.equal(BigInt(expectedToken));

    await adapter.launch(vault.target, quote.target, config);
    const token = await ethers.getContractAt("BankrMockToken", expectedToken);
    expect(await token.balanceOf(vault.target)).to.equal(e("1"));
    expect(await token.balanceOf(adapter.target)).to.equal(0);
    expect(await quote.allowance(adapter.target, native.target)).to.equal(0);
    const escrow = await native.escrowOf(expectedToken);
    const distributor = await native.distributorOf(expectedToken);
    await vault.finish(escrow, distributor);
    expect(await token.balanceOf(vault.target)).to.equal(e("91"));
    expect(await token.balanceOf(escrow)).to.equal(0);
    expect(await (await ethers.getContractAt("BankrMockDistributor", distributor)).rewardExcluded(vault.target)).to.equal(true);
    expect(await ledger.claimRestricted(vault.target)).to.equal(true);
    expect(await ledger.isClaimOperator(vault.target, adapter.target)).to.equal(true);
  });

  it("refunds unused dev-buy quote to the launching factory and never retains allowance or shares", async function () {
    const { factory, adapter, vault, quote, native, config, expectedToken } = await fixture();
    await native.configure(e("1"), 7500, false, false);
    await adapter.launch(vault.target, quote.target, config);
    expect(await quote.balanceOf(factory.address)).to.equal(e("8.5"));
    expect(await quote.balanceOf(adapter.target)).to.equal(0);
    expect(await quote.allowance(adapter.target, native.target)).to.equal(0);
    expect(await (await ethers.getContractAt("BankrMockToken", expectedToken)).balanceOf(adapter.target)).to.equal(0);
  });

  it("counts pending and previously settled quote, pays only the registered vault, and rejects outside claim timing", async function () {
    const { factory, stranger, adapter, vault, quote, native, ledger, config, expectedToken } = await fixture();
    await adapter.launch(vault.target, quote.target, config);
    const [id] = await native.poolOf(expectedToken);
    const creator = ethers.solidityPackedKeccak256(["bytes32", "string"], [id, "creator"]);
    const decay = ethers.solidityPackedKeccak256(["bytes32", "string"], [id, "decay"]);
    await quote.mint(ledger.target, e("7"));
    await ledger.credit(creator, vault.target, e("3"));
    await ledger.credit(decay, vault.target, e("1"));
    await ledger.creditSettled(vault.target, quote.target, e("3"));
    expect(await adapter.pendingRevenue(expectedToken, quote.target, vault.target)).to.equal(e("7"));
    await ledger.connect(stranger).settle([creator, decay], [vault.target]); // restricted: skipped
    expect(await adapter.pendingRevenue(expectedToken, quote.target, vault.target)).to.equal(e("7"));
    await expect(adapter.connect(stranger).claimRevenue(expectedToken, quote.target, vault.target))
      .to.be.revertedWithCustomError(adapter, "Unauthorized");
    await expect(adapter.claimRevenue(expectedToken, quote.target, stranger.address))
      .to.be.revertedWithCustomError(adapter, "UnknownMarket");
    const before = await quote.balanceOf(factory.address);
    await vault.claim(adapter.target, expectedToken, quote.target);
    expect(await quote.balanceOf(vault.target)).to.equal(e("7"));
    expect(await quote.balanceOf(factory.address)).to.equal(before);
    expect(await adapter.pendingRevenue(expectedToken, quote.target, vault.target)).to.equal(0);
  });

  it("rejects missing claim restrictions, unpinned native plans, and unauthorized launches", async function () {
    const { stranger, adapter, vault, quote, config, data } = await fixture();
    await expect(adapter.connect(stranger).launch(vault.target, quote.target, config))
      .to.be.revertedWithCustomError(adapter, "Unauthorized");
    const bareVault = await (await ethers.getContractFactory("BankrMockVault")).deploy();
    await expect(adapter.launch(bareVault.target, quote.target, config))
      .to.be.revertedWithCustomError(adapter, "ClaimPolicyNotPrepared");
    await expect(adapter.launch(vault.target, quote.target, encoded(config, { ...data, expectedTermsHash: ethers.ZeroHash })))
      .to.be.revertedWithCustomError(adapter, "InvalidConfiguration");
    await expect(adapter.launch(vault.target, quote.target, config, { value: 1 }))
      .to.be.revertedWithCustomError(adapter, "InvalidConfiguration");
  });

  it("reverts the entire launch if takeover is enabled, pool identity is inconsistent, or creator inventory is insufficient", async function () {
    const { adapter, vault, quote, native, config, expectedToken } = await fixture();
    await native.configure(e("1"), 10000, true, false);
    await expect(adapter.launch(vault.target, quote.target, config))
      .to.be.revertedWithCustomError(adapter, "CommunityTakeoverEnabled");
    expect(await ethers.provider.getCode(expectedToken)).to.equal("0x");
    await native.configure(e("1"), 10000, false, true);
    await expect(adapter.launch(vault.target, quote.target, config))
      .to.be.revertedWithCustomError(adapter, "InvalidNativeResult");
    await native.configure(e("1"), 10000, false, false);
    await expect(adapter.launch(vault.target, quote.target, { ...config, minCreatorShares: e("12") }))
      .to.be.revertedWithCustomError(adapter, "InvalidNativeResult");
    expect(await ethers.provider.getCode(expectedToken)).to.equal("0x");
  });

  it("rejects a taxed quote before native launch so the budget cannot silently shrink", async function () {
    const { adapter, vault, quote, config, expectedToken } = await fixture();
    await quote.setTransferFee(100);
    await expect(adapter.launch(vault.target, quote.target, config))
      .to.be.revertedWithCustomError(adapter, "UnsupportedTransferBehavior");
    expect(await ethers.provider.getCode(expectedToken)).to.equal("0x");
  });

  it("preserves optional native quote-holder dividends and LP allocations with a positive Fusion residual", async function () {
    const { adapter, vault, quote, config, data } = await fixture();
    const enabled = encoded(config, { ...data, holdersBps: 2500, autoLpBps: 3000 });
    const p = await adapter.buildParams(vault.target, quote.target, enabled);
    expect(p.econ.holdersBps).to.equal(2500);
    expect(p.econ.autoLpBps).to.equal(3000);
    expect(p.econ.buybackBps).to.equal(0);
    expect(p.econ.vestToHoldersBps).to.equal(0);
    expect(p.feeRecipients[0].recipient).to.equal(vault.target);
    expect(p.feeRecipients[0].shareBps).to.equal(10000);
    await adapter.launch(vault.target, quote.target, enabled);
    await expect(adapter.buildParams(vault.target, quote.target, encoded(config, { ...data, holdersBps: 7000, autoLpBps: 3000 })))
      .to.be.revertedWithCustomError(adapter, "InvalidConfiguration");
    await expect(adapter.buildParams(vault.target, quote.target, encoded(config, { ...data, holdersBps: 10001 })))
      .to.be.revertedWithCustomError(adapter, "InvalidConfiguration");
  });

  it("pays a WETH launch buy through the source-supported approved ERC20 path without native value", async function () {
    const { factory, adapter, native, vault, quote, config } = await fixture({ wrapped: true });
    expect(await native.weth()).to.equal(quote.target);
    await adapter.launch(vault.target, quote.target, config);
    expect(await quote.balanceOf(factory.address)).to.equal(e("8"));
    expect(await quote.balanceOf(native.target)).to.equal(e("2"));
    expect(await quote.allowance(adapter.target, native.target)).to.equal(0);
    expect(await ethers.provider.getBalance(adapter.target)).to.equal(0);
    expect(await ethers.provider.getBalance(native.target)).to.equal(0);
  });
});
