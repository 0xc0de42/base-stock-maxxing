const { expect } = require('chai');
const { ethers } = require('hardhat');

async function fixture() {
  const [allocator, vault, llp, hlp, other] = await ethers.getSigners();
  const token = await ethers.deployContract('FusionTestToken', ['USDC', 6]);
  const messenger = await ethers.deployContract('CctpMessengerFixture');
  const args = [token, messenger, allocator, vault, llp, hlp];
  const dispatcher = await ethers.deployContract('CctpUsdcDispatcher', args);
  const deadline = (await ethers.provider.getBlock('latest')).timestamp + 3600;
  await token.mint(allocator, 2000000);
  await token.mint(dispatcher, 47);
  await token.approve(dispatcher, 2000000);
  return { allocator, vault, llp, hlp, other, token, messenger, args, dispatcher, deadline };
}

async function balances({ allocator, token, dispatcher, messenger }) {
  return Promise.all([
    token.balanceOf(allocator), token.balanceOf(dispatcher), token.balanceOf(messenger),
    token.allowance(allocator, dispatcher), token.allowance(dispatcher, messenger),
    dispatcher.sequence(1), dispatcher.sequence(2),
  ]);
}

describe('CctpUsdcDispatcher on a deterministic messenger fixture', function () {
  it('requires two distinct recipients, a treasury, a vault and deployed dependencies', async function () {
    const { dispatcher, args, other } = await fixture();
    for (const [position, value] of [[0, other], [1, other], [2, ethers.ZeroAddress], [3, ethers.ZeroAddress],
      [4, ethers.ZeroAddress], [5, ethers.ZeroAddress], [5, args[4]]]) {
      await expect(ethers.deployContract('CctpUsdcDispatcher', args.with(position, value)))
        .to.be.revertedWithCustomError(dispatcher, 'InvalidConfiguration');
    }
  });

  it('pins domains, recipients, finality and gross debit while preserving donations', async function () {
    const state = await fixture();
    const { dispatcher, token, messenger, vault, llp, hlp, deadline } = state;
    const { chainId } = await ethers.provider.getNetwork();
    for (const [route, domain, receiver, fee] of [[1, 0, llp, 0], [2, 19, hlp, 12]]) {
      const operation = await dispatcher.nextOperationId(route);
      expect(operation).to.equal(ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(
        ['uint256', 'address', 'uint8', 'uint256'], [chainId, vault.address, route, 0])));
      const recipient = ethers.zeroPadValue(receiver.address, 32);
      const args = [route, 1000000, fee, 1000000 - fee, deadline, operation];
      await expect(dispatcher.dispatch(...args))
        .to.emit(messenger, 'FixtureDebit')
        .withArgs(dispatcher.target, 1000000, domain, recipient, token.target, ethers.ZeroHash, fee, 2000)
        .and.to.emit(dispatcher, 'Dispatched')
        .withArgs(route, operation, domain, recipient, 1000000, fee, 1000000 - fee);
      expect(await dispatcher.nextOperationId(route)).not.to.equal(operation);
      await expect(dispatcher.dispatch(...args)).to.be.revertedWithCustomError(dispatcher, 'InvalidOperation');
    }
    expect(await balances(state)).to.deep.equal([0n, 47n, 2000000n, 0n, 0n, 1n, 1n]);
  });

  it('rejects wrong vault, swapped route IDs, expired operations and inadequate fee-adjusted proceeds', async function () {
    const state = await fixture();
    const { dispatcher, other, deadline, args } = state;
    const before = await balances(state);
    const second = await ethers.deployContract('CctpUsdcDispatcher', args.with(3, other));
    const operation = await dispatcher.nextOperationId(1);
    const request = [1, 1000, 5, 995, deadline, operation];
    await expect(dispatcher.connect(other).dispatch(...request)).to.be.revertedWithCustomError(dispatcher, 'Unauthorized');
    await expect(second.dispatch(...request)).to.be.revertedWithCustomError(second, 'InvalidOperation');
    for (const [index, bad, error] of [
      [0, 0, 'InvalidRoute'], [0, 3, 'InvalidRoute'], [0, 2, 'InvalidOperation'],
      [1, 0, 'InvalidProceeds'], [2, 1000, 'InvalidProceeds'], [3, 0, 'InvalidProceeds'],
      [3, 996, 'InvalidProceeds'], [4, 1, 'Expired'], [5, ethers.ZeroHash, 'InvalidOperation'],
    ]) {
      await expect(dispatcher.dispatch(...request.with(index, bad))).to.be.revertedWithCustomError(dispatcher, error);
    }
    expect(await balances(state)).to.deep.equal(before);
  });

  it('restores the same operation and funds after insufficient credit, stale fees or incomplete debits', async function () {
    const state = await fixture();
    const { dispatcher, token, messenger, deadline } = state;
    const request = [2, 1000, 5, 995, deadline, await dispatcher.nextOperationId(2)];
    const before = await balances(state);
    await expect(dispatcher.dispatch(...request.with(1, 2000001))).to.be.reverted;
    expect(await balances(state)).to.deep.equal(before);
    await messenger.configure(6, false);
    await expect(dispatcher.dispatch(...request)).to.be.revertedWithCustomError(messenger, 'InsufficientFee');
    expect(await balances(state)).to.deep.equal(before);
    await messenger.configure(5, true);
    await expect(dispatcher.dispatch(...request)).to.be.revertedWithCustomError(dispatcher, 'BalanceMismatch');
    expect(await balances(state)).to.deep.equal(before);
    await messenger.configure(5, false);
    await token.setTax(true);
    await expect(dispatcher.dispatch(...request)).to.be.revertedWithCustomError(dispatcher, 'BalanceMismatch');
    expect(await balances(state)).to.deep.equal(before);
    await token.setTax(false);
    await dispatcher.dispatch(...request);
    expect(await balances(state)).to.deep.equal([1999000n, 47n, 1000n, 1999000n, 0n, 0n, 1n]);
  });
});
