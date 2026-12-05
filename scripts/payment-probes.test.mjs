import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_RECEIVER, RAILS, assertPreview, errorCode, probePayments } from './payment-probes.mjs';
import { notify } from './notify-feishu.mjs';
const lightning = { dryrun: true, provider: 'phoenixd', source: { quotedSats: 1000, refSats: 990 }, destination: { chainId: '8453', tokenSymbol: 'USDC', amount: '1' }, expiresAt: null };
const base = { id: null, status: 'dryrun', source: { chainId: '8453', tokenSymbol: 'USDC', amount: '1.01', fee: '0.01', receiverAddress: null }, destination: { chainId: '8453', tokenSymbol: 'USDC', amount: '1' }, feeInfo: { provider: 'rozo' } };
test('real preview contracts require no payable invoice or deposit', () => {
  assertPreview('lightning', lightning); assertPreview('base', base);
  for (const payload of [{ ...base, id: 'real-order' }, { ...lightning, lnInvoice: 'payable' }, { ...base, databaseError: 'schema' }, { ...base, source: { amount: 'NaN', fee: 0 } }]) assert.throws(() => assertPreview('base', payload));
});
test('every rail uses URL dryrun and never sends a real create', async () => {
  const calls = [];
  const results = await probePayments(async (url, options) => {
    assert.equal(options.headers.Origin, 'https://checkout.rozo.ai');
    const body = JSON.parse(options.body);
    calls.push([url, body]);
    return { status: 200, json: async () => body.source.chainId === 'lightning' ? lightning : { ...base, source: { ...base.source, ...body.source } } };
  });
  assert.equal(results.length, RAILS.length);
  assert.equal(results.filter((r) => r.ok).length, RAILS.length);
  assert.deepEqual(calls.map(([, body]) => `${body.source.chainId}:${body.source.tokenSymbol}`), RAILS.map((r) => `${r.chainId}:${r.tokenSymbol}`));
  assert(calls.every(([url, body]) => url.endsWith('?dryrun=true') && body.appId === 'merchant_openrouter'));
  assert(calls.every(([, body]) => body.destination.receiverAddress === DEFAULT_RECEIVER));
});
test('a tier refusal is reported with only its sanitized error code', async () => {
  const results = await probePayments(async () => ({ status: 400, json: async () => ({ error: { code: 'destinationTierReceiverRequired', message: 'secret-ish detail 0xabc' } }) }));
  assert(results.every((r) => !r.ok && r.reason === 'HTTP 400 destinationTierReceiverRequired'));
  assert.equal(errorCode({ error: { code: '<b>x</b>' } }), null);
  assert.equal(errorCode({ errorCode: 'quoteUnavailable' }), 'quoteUnavailable');
  const nonJson = await probePayments(async () => ({ status: 502, json: async () => { throw new Error('html'); } }));
  assert(nonJson.every((r) => r.reason === 'HTTP 502'));
});
test('the receiver override must be an EVM address', async () => {
  await assert.rejects(probePayments(async () => { throw new Error('unreachable'); }, 'merchant_openrouter', 'not-an-address'));
  const calls = [];
  await probePayments(async (url, options) => { calls.push(JSON.parse(options.body)); throw new Error('network'); }, 'merchant_openrouter', '0x0000000000000000000000000000000000000001');
  assert(calls.every((b) => b.destination.receiverAddress === '0x0000000000000000000000000000000000000001'));
});
test('covers native coins and USDT rails, with unique labels', () => {
  const pairs = RAILS.map((r) => `${r.chainId}:${r.tokenSymbol}`);
  for (const p of ['8453:ETH', '1:ETH', '42161:ETH', '56:BNB', '900:SOL', '900:USDT', '56:USDT']) assert(pairs.includes(p), p);
  assert.equal(new Set(RAILS.map((r) => r.rail)).size, RAILS.length);
});
test('a preview for a different source than requested fails', async () => {
  const results = await probePayments(async (url, options) => {
    const body = JSON.parse(options.body);
    return { status: 200, json: async () => body.source.chainId === 'lightning' ? lightning : base };
  });
  assert.deepEqual(results.filter((r) => !r.ok).map((r) => r.rail), RAILS.filter((r) => r.rail !== 'lightning' && r.rail !== 'base').map((r) => r.rail));
});
test('HTTP errors and network uncertainty fail without retry', async () => {
  let calls = 0;
  const results = await probePayments(async () => { calls++; throw new Error('network'); });
  assert.equal(calls, RAILS.length); assert(results.every((r) => !r.ok));
});
test('notification cannot silently succeed without secret or Feishu acceptance', async () => {
  await assert.rejects(notify(async () => {}, {}));
  const env = { FEISHU_WEBHOOK: 'https://open.feishu.cn/open-apis/bot/v2/hook/test' };
  await assert.rejects(notify(async () => ({ ok: true, json: async () => ({ code: 1 }) }), env));
  await notify(async () => ({ ok: true, json: async () => ({ code: 0 }) }), env);
});
test('only the intents price-drop pause is a warning, and only on native-coin rails', async () => {
  const crash = (sym) => `${sym} payins are paused after a sharp price move; try again later or pay with USDC/USDT`;
  const results = await probePayments(async (url, options) => {
    const { tokenSymbol } = JSON.parse(options.body).source;
    return { status: 503, json: async () => ({ error: { code: 'nativePayinPaused', message: crash(tokenSymbol) } }) };
  });
  const native = new Set(['base-eth', 'ethereum-eth', 'arbitrum-eth', 'bsc-bnb', 'solana-sol']);
  for (const r of results) {
    if (native.has(r.rail)) assert.deepEqual([r.ok, r.warning], [true, 'HTTP 503 nativePayinPaused'], r.rail);
    else assert.equal(r.ok, false, r.rail);
  }
  // Same code, real backend failures: must still fail.
  for (const message of ['ETH payins are paused: price history unavailable', 'ETH payins are paused: open quote check failed',
    'native payins are paused: daily volume check failed', undefined]) {
    const res = await probePayments(async () => ({ status: 503, json: async () => ({ error: { code: 'nativePayinPaused', message } }) }));
    assert(res.every((r) => !r.ok), String(message));
  }
  const other = await probePayments(async () => ({ status: 502, json: async () => ({ error: { code: 'nativePayinPaused', message: crash('ETH') } }) }));
  assert(other.every((r) => !r.ok));
});
