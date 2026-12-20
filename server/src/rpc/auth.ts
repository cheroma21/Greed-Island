import { configFromContext } from '../core/config';
import { Codes, rpcError } from '../core/errors';
import { sessionUserId } from '../core/jwt';
import { ensureAccount } from './context';

/** Device-ID login exists only for the Simulator and automated tests. */
export function beforeAuthenticateDevice(
  ctx: nkruntime.Context,
  logger: nkruntime.Logger,
  _nk: nkruntime.Nakama,
  data: nkruntime.AuthenticateDeviceRequest,
): nkruntime.AuthenticateDeviceRequest {
  if (!configFromContext(ctx).allowDevAuth) {
    logger.warn('rejected device authentication: ALLOW_DEV_AUTH is off');
    throw rpcError(Codes.PERMISSION_DENIED, 'device authentication is disabled');
  }
  return data;
}

export function afterAuthenticateDevice(
  ctx: nkruntime.Context,
  logger: nkruntime.Logger,
  nk: nkruntime.Nakama,
  data: nkruntime.Session,
  _request: nkruntime.AuthenticateDeviceRequest,
): void {
  ensureAccount(nk, ctx.userId || sessionUserId(data.token), 'device');
  if (data.created) logger.info('new dev account created');
}

export function afterAuthenticateApple(
  ctx: nkruntime.Context,
  logger: nkruntime.Logger,
  nk: nkruntime.Nakama,
  data: nkruntime.Session,
  _request: nkruntime.AuthenticateAppleRequest,
): void {
  ensureAccount(nk, ctx.userId || sessionUserId(data.token), 'apple');
  if (data.created) logger.info('new account created via Sign in with Apple');
}
