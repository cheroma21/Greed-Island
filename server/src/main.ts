// Nakama runtime entry point. Every RPC, match handler and hook is registered here.
// Handlers must be top-level function declarations (see build.mjs).
import { rpcHealthcheck } from './rpc/healthcheck';

function InitModule(
  _ctx: nkruntime.Context,
  logger: nkruntime.Logger,
  _nk: nkruntime.Nakama,
  initializer: nkruntime.Initializer,
): void {
  initializer.registerRpc('healthcheck', rpcHealthcheck);
  logger.info('greed-island modules loaded (v%s)', __SERVER_VERSION__);
}

// Keep InitModule in the bundle: Nakama calls it by name, so nothing else references it.
// eslint-disable-next-line @typescript-eslint/no-unused-expressions
!InitModule && InitModule.bind(null);
