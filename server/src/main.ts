// Nakama runtime entry point. Every RPC, match handler and hook is registered here.
// Handlers must be top-level function declarations (see build.mjs).
import { parseConfig } from './core/config';
import { rpcAccountGet } from './rpc/account';
import { rpcAttestChallenge, rpcAttestRegister } from './rpc/attest';
import {
  afterAuthenticateApple,
  afterAuthenticateDevice,
  beforeAuthenticateDevice,
} from './rpc/auth';
import { rpcHealthcheck } from './rpc/healthcheck';
import { rpcLocationReport } from './rpc/location';
import { rpcPhoneConfirm, rpcPhoneStart } from './rpc/phone';

function InitModule(
  ctx: nkruntime.Context,
  logger: nkruntime.Logger,
  _nk: nkruntime.Nakama,
  initializer: nkruntime.Initializer,
): void {
  // Fail fast: a misconfigured server must not start.
  const config = parseConfig(ctx.env);

  initializer.registerBeforeAuthenticateDevice(beforeAuthenticateDevice);
  initializer.registerAfterAuthenticateDevice(afterAuthenticateDevice);
  initializer.registerAfterAuthenticateApple(afterAuthenticateApple);

  initializer.registerRpc('healthcheck', rpcHealthcheck);
  initializer.registerRpc('account_get', rpcAccountGet);
  initializer.registerRpc('phone_start', rpcPhoneStart);
  initializer.registerRpc('phone_confirm', rpcPhoneConfirm);
  initializer.registerRpc('attest_challenge', rpcAttestChallenge);
  initializer.registerRpc('attest_register', rpcAttestRegister);
  initializer.registerRpc('location_report', rpcLocationReport);

  logger.info(
    'greed-island modules loaded (v%s, env=%s, sms=%s, attest=%s, devAuth=%s)',
    __SERVER_VERSION__,
    config.environment,
    config.smsProvider,
    config.attestMode,
    String(config.allowDevAuth),
  );
}

// Keep InitModule in the bundle: Nakama calls it by name, so nothing else references it.
// eslint-disable-next-line @typescript-eslint/no-unused-expressions
!InitModule && InitModule.bind(null);
