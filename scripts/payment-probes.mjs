import { pathToFileURL } from 'node:url';

export const API = 'https://aozudqtlykbhzbuzalzz.supabase.co/functions/v1/payment-api';
// Since 2026-11-24 merchant_openrouter uses amount-banded destination tiers
// (intents merchant_destination_tiers): a preview without an approved Base USDC
// receiver is refused with destinationTierReceiverRequired. This is the public
// T2 funder wallet (band starts at $0, so a $1 preview always fits). Override
// with FE_GATE_PROBE_RECEIVER when the tier wallets rotate.
export const DEFAULT_RECEIVER = '0x963bd9c6F6d18c816f6DDBB75456E499c0CF7Fc3';
// Every source rail OpenRouter checkout accepts in production. Rail names are
// the log/alert labels; keep 'lightning' and 'base' stable for alert history.
export const RAILS = [
  { rail: 'lightning', chainId: 'lightning', tokenSymbol: 'BTC' },
  { rail: 'base', chainId: '8453', tokenSymbol: 'USDC' },
  { rail: 'base-eth', chainId: '8453', tokenSymbol: 'ETH' },
  { rail: 'ethereum-eth', chainId: '1', tokenSymbol: 'ETH' },
  { rail: 'arbitrum-eth', chainId: '42161', tokenSymbol: 'ETH' },
  { rail: 'bsc-bnb', chainId: '56', tokenSymbol: 'BNB' },
  { rail: 'solana-sol', chainId: '900', tokenSymbol: 'SOL' },
  { rail: 'solana-usdt', chainId: '900', tokenSymbol: 'USDT' },
  { rail: 'bsc-usdt', chainId: '56', tokenSymbol: 'USDT' },
];
// Native-coin rails pause by design during a sharp price drop (intents
// payment-api native volatility guard: HTTP 503 nativePayinPaused, resumes on
// its own). That is a warning, not a broken checkout. The same code also covers
// real backend failures (price history unavailable, open quote or daily volume
// check failed), so only the crash message from intents
// shared/native-payin-policy.ts nativeCrashPausedMessage() is downgraded.
// Stablecoin and Lightning rails never pause this way: the same code fails.
export const PAUSE_CODE = 'nativePayinPaused';
export const CRASH_PAUSE_RE = /^[A-Z0-9]{2,10} payins are paused after a sharp price move; /;
export const isNativeRail = (tokenSymbol) => !['USDC', 'USDT', 'BTC'].includes(tokenSymbol);
export const isCrashPause = (status, body, tokenSymbol) => status === 503 && errorCode(body) === PAUSE_CODE
  && typeof body?.error?.message === 'string' && CRASH_PAUSE_RE.test(body.error.message) && isNativeRail(tokenSymbol);
const positive = (v) => v !== null && v !== '' && Number.isFinite(Number(v)) && Number(v) > 0;
export function assertPreview(rail, body, expected) {
  if (!body || body.error || body.errorCode || body.databaseError || body.id || body.lnInvoice || body.source?.receiverAddress) throw new Error('preview returned an error or payable order');
  if (rail === 'lightning') {
    if (body.dryrun !== true || body.provider !== 'phoenixd' || !positive(body.source?.quotedSats) || !positive(body.source?.refSats) || body.expiresAt !== null) throw new Error('invalid Lightning preview');
  } else if (body.status !== 'dryrun' || body.id !== null || !positive(body.source?.amount) || !positive(body.destination?.amount) || body.source?.fee === null || body.source?.fee === undefined || !Number.isFinite(Number(body.source.fee)) || Number(body.source.fee) < 0 || !body.feeInfo) {
    throw new Error('invalid preview');
  }
  // A non-Lightning preview must echo the requested source, so a silent
  // fallback to another rail cannot pass as this one.
  if (expected && rail !== 'lightning' && (String(body.source?.chainId) !== expected.chainId || body.source?.tokenSymbol !== expected.tokenSymbol)) throw new Error('preview source mismatch');
  if (body.destination?.chainId !== '8453' || body.destination?.tokenSymbol !== 'USDC' || Number(body.destination?.amount) !== 1) throw new Error('wrong preview destination/amount');
}

// Only a short identifier-like API error code is ever logged, never the body.
export function errorCode(body) {
  const code = body?.error?.code ?? body?.errorCode;
  return typeof code === 'string' && /^[A-Za-z0-9_]{1,64}$/.test(code) ? code : null;
}

export async function probePayments(fetcher = fetch, appId = 'merchant_openrouter', receiverAddress = DEFAULT_RECEIVER) {
  if (!/^0x[0-9a-fA-F]{40}$/.test(receiverAddress)) throw new Error('FE_GATE_PROBE_RECEIVER is not an EVM address');
  const results = [];
  for (const { rail, chainId, tokenSymbol } of RAILS) {
    let reason = null;
    try {
      const response = await fetcher(`${API}/payments?dryrun=true`, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(30_000),
        headers: { 'Content-Type': 'application/json', Origin: 'https://checkout.rozo.ai' },
        body: JSON.stringify({ appId, type: 'exactOut', source: { chainId, tokenSymbol }, destination: { chainId: '8453', tokenSymbol: 'USDC', amount: '1', receiverAddress } }),
      });
      if (response.status !== 200) {
        let code = null; let errBody = null;
        try { errBody = await response.json(); code = errorCode(errBody); } catch { /* non-JSON error body */ }
        reason = `HTTP ${response.status}${code ? ` ${code}` : ''}`;
        if (isCrashPause(response.status, errBody, tokenSymbol)) {
          results.push({ rail, ok: true, warning: reason });
          continue;
        }
        throw new Error(reason);
      }
      assertPreview(rail, await response.json(), { chainId, tokenSymbol });
      results.push({ rail, ok: true });
    } catch {
      // Never serialize responses, wallet data, URLs or SDK error objects.
      results.push({ rail, ok: false, reason });
    }
  }
  return results;
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const results = await probePayments(fetch, process.env.FE_GATE_PROBE_APP_ID || 'merchant_openrouter', process.env.FE_GATE_PROBE_RECEIVER || DEFAULT_RECEIVER);
  for (const result of results) console.log(`${result.ok ? (result.warning ? 'WARN' : 'ok') : 'FAIL'} checkout-${result.rail} quote-preview${result.reason ? ` (${result.reason})` : ''}${result.warning ? ` (${result.warning}, native price-drop pause by design)` : ''}`);
  if (results.some((r) => !r.ok)) process.exitCode = 1;
}
