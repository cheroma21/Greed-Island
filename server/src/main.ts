// Nakama runtime entry point. Every RPC, match handler and hook is registered here.
// Handlers must be top-level function declarations (see build.mjs).
import { parseConfig } from './core/config';
import { rpcAccountGet } from './rpc/account';
import {
  beforeAuthenticateEmail,
  rpcAdminCardDelete,
  rpcAdminCardList,
  rpcAdminCardUpsert,
  rpcAdminCreate,
  rpcAdminGrant,
  rpcAdminInventory,
  rpcAdminLedger,
  rpcAdminMe,
  rpcAdminPlayerFind,
  rpcAdminSeasonCreate,
  rpcAdminSeasonList,
  rpcAdminSeasonSetStatus,
  rpcAdminTopup,
} from './rpc/admin';
import {
  rpcAdminAreaDelete,
  rpcAdminAreaList,
  rpcAdminAreaUpsert,
  rpcAdminBattleExpire,
  rpcAdminLairDelete,
  rpcAdminLairList,
  rpcAdminLairUpsert,
  rpcAdminLootDelete,
  rpcAdminLootList,
  rpcAdminLootUpsert,
  rpcAdminMonsterDelete,
  rpcAdminMonsterList,
  rpcAdminMonsterUpsert,
  rpcAdminSettingsGet,
  rpcAdminSettingsSet,
} from './rpc/adminWorld';
import {
  rpcAdminBundleDelete,
  rpcAdminBundleList,
  rpcAdminBundleUpload,
  rpcAdminChallengeDelete,
  rpcAdminChallengeList,
  rpcAdminChallengeUpsert,
} from './rpc/adminChallenges';
import { rpcAttestChallenge, rpcAttestRegister } from './rpc/attest';
import {
  afterAuthenticateApple,
  afterAuthenticateDevice,
  beforeAuthenticateDevice,
} from './rpc/auth';
import { rpcBattleAction, rpcBattleGet, rpcBattleStart } from './rpc/battle';
import { rpcPvpAccept, rpcPvpCancel, rpcPvpChallenge, rpcPvpGet } from './rpc/pvp';
import { rpcRemoteCancel, rpcRemoteGet, rpcRemoteReady } from './rpc/remote';
import {
  rpcChallengeAbandon,
  rpcChallengeCheckin,
  rpcChallengeGet,
  rpcChallengeStart,
  rpcChallengesHere,
  rpcChallengeSubmit,
} from './rpc/challenges';
import { rpcHealthcheck } from './rpc/healthcheck';
import { rpcInventoryGet, rpcInventoryMove } from './rpc/inventory';
import { rpcLocationReport } from './rpc/location';
import { rpcPhoneConfirm, rpcPhoneStart } from './rpc/phone';
import {
  rpcAdminReportList,
  rpcAdminReportResolve,
  rpcFriendsPositions,
  rpcGhostSet,
  rpcHeatZones,
  rpcNearby,
  rpcProximityReport,
  rpcProximityToken,
  rpcReportPlayer,
} from './rpc/presence';
import {
  rpcPartyDecline,
  rpcPartyGet,
  rpcPartyInvite,
  rpcPartyJoin,
  rpcPartyKick,
  rpcPartyLeave,
} from './rpc/parties';
import {
  rpcTradeCancel,
  rpcTradeConfirm,
  rpcTradeGet,
  rpcTradeOffer,
  rpcTradeOpen,
} from './rpc/trades';
import {
  rpcAdminEventDelete,
  rpcAdminEventList,
  rpcAdminEventUpsert,
  rpcAdminShopDelete,
  rpcAdminShopList,
  rpcAdminShopUpsert,
} from './rpc/adminEvents';
import {
  rpcAdminPartnerDelete,
  rpcAdminPartnerList,
  rpcAdminPartnerLogin,
  rpcAdminPartnerUpsert,
} from './rpc/adminPartners';
import {
  rpcAdminNpcDelete,
  rpcAdminNpcList,
  rpcAdminNpcTest,
  rpcAdminNpcTurns,
  rpcAdminNpcUpsert,
} from './rpc/adminNpcs';
import {
  rpcAdminClaimSet,
  rpcAdminExclusionSet,
  rpcAdminFinaleGet,
  rpcAdminQuizList,
  rpcAdminQuizSet,
} from './rpc/adminFinale';
import { rpcAdminFinaleTick, rpcFinaleAnswer, rpcFinaleGet } from './rpc/finale';
import { rpcNpcsNearby, rpcNpcTalk } from './rpc/npcs';
import { rpcPartnerHome } from './rpc/partners';
import { rpcShopsHere, rpcShopTrade } from './rpc/shops';
import { rpcSpawnsNearby } from './rpc/spawns';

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
  initializer.registerBeforeAuthenticateEmail(beforeAuthenticateEmail);

  initializer.registerRpc('healthcheck', rpcHealthcheck);
  initializer.registerRpc('account_get', rpcAccountGet);
  initializer.registerRpc('phone_start', rpcPhoneStart);
  initializer.registerRpc('phone_confirm', rpcPhoneConfirm);
  initializer.registerRpc('attest_challenge', rpcAttestChallenge);
  initializer.registerRpc('attest_register', rpcAttestRegister);
  initializer.registerRpc('location_report', rpcLocationReport);
  initializer.registerRpc('inventory_get', rpcInventoryGet);
  initializer.registerRpc('inventory_move', rpcInventoryMove);
  initializer.registerRpc('spawns_nearby', rpcSpawnsNearby);
  initializer.registerRpc('battle_start', rpcBattleStart);
  initializer.registerRpc('battle_action', rpcBattleAction);
  initializer.registerRpc('battle_get', rpcBattleGet);
  initializer.registerRpc('pvp_get', rpcPvpGet);
  initializer.registerRpc('pvp_challenge', rpcPvpChallenge);
  initializer.registerRpc('pvp_accept', rpcPvpAccept);
  initializer.registerRpc('pvp_cancel', rpcPvpCancel);
  initializer.registerRpc('remote_get', rpcRemoteGet);
  initializer.registerRpc('remote_ready', rpcRemoteReady);
  initializer.registerRpc('remote_cancel', rpcRemoteCancel);
  initializer.registerRpc('challenges_here', rpcChallengesHere);
  initializer.registerRpc('challenge_start', rpcChallengeStart);
  initializer.registerRpc('challenge_get', rpcChallengeGet);
  initializer.registerRpc('challenge_checkin', rpcChallengeCheckin);
  initializer.registerRpc('challenge_submit', rpcChallengeSubmit);
  initializer.registerRpc('challenge_abandon', rpcChallengeAbandon);

  initializer.registerRpc('admin_create', rpcAdminCreate);
  initializer.registerRpc('admin_me', rpcAdminMe);
  initializer.registerRpc('admin_season_list', rpcAdminSeasonList);
  initializer.registerRpc('admin_season_create', rpcAdminSeasonCreate);
  initializer.registerRpc('admin_season_set_status', rpcAdminSeasonSetStatus);
  initializer.registerRpc('admin_card_list', rpcAdminCardList);
  initializer.registerRpc('admin_card_upsert', rpcAdminCardUpsert);
  initializer.registerRpc('admin_card_delete', rpcAdminCardDelete);
  initializer.registerRpc('admin_player_find', rpcAdminPlayerFind);
  initializer.registerRpc('admin_inventory', rpcAdminInventory);
  initializer.registerRpc('admin_grant', rpcAdminGrant);
  initializer.registerRpc('admin_ledger', rpcAdminLedger);
  initializer.registerRpc('admin_topup', rpcAdminTopup);
  initializer.registerRpc('admin_settings_get', rpcAdminSettingsGet);
  initializer.registerRpc('admin_settings_set', rpcAdminSettingsSet);
  initializer.registerRpc('admin_loot_list', rpcAdminLootList);
  initializer.registerRpc('admin_loot_upsert', rpcAdminLootUpsert);
  initializer.registerRpc('admin_loot_delete', rpcAdminLootDelete);
  initializer.registerRpc('admin_monster_list', rpcAdminMonsterList);
  initializer.registerRpc('admin_monster_upsert', rpcAdminMonsterUpsert);
  initializer.registerRpc('admin_monster_delete', rpcAdminMonsterDelete);
  initializer.registerRpc('admin_area_list', rpcAdminAreaList);
  initializer.registerRpc('admin_area_upsert', rpcAdminAreaUpsert);
  initializer.registerRpc('admin_area_delete', rpcAdminAreaDelete);
  initializer.registerRpc('admin_lair_list', rpcAdminLairList);
  initializer.registerRpc('admin_lair_upsert', rpcAdminLairUpsert);
  initializer.registerRpc('admin_lair_delete', rpcAdminLairDelete);
  initializer.registerRpc('admin_battle_expire', rpcAdminBattleExpire);
  initializer.registerRpc('admin_bundle_list', rpcAdminBundleList);
  initializer.registerRpc('admin_bundle_upload', rpcAdminBundleUpload);
  initializer.registerRpc('admin_bundle_delete', rpcAdminBundleDelete);
  initializer.registerRpc('admin_challenge_list', rpcAdminChallengeList);
  initializer.registerRpc('admin_challenge_upsert', rpcAdminChallengeUpsert);
  initializer.registerRpc('admin_challenge_delete', rpcAdminChallengeDelete);
  initializer.registerRpc('proximity_token', rpcProximityToken);
  initializer.registerRpc('proximity_report', rpcProximityReport);
  initializer.registerRpc('nearby', rpcNearby);
  initializer.registerRpc('ghost_set', rpcGhostSet);
  initializer.registerRpc('friends_positions', rpcFriendsPositions);
  initializer.registerRpc('heat_zones', rpcHeatZones);
  initializer.registerRpc('report_player', rpcReportPlayer);
  initializer.registerRpc('party_get', rpcPartyGet);
  initializer.registerRpc('party_invite', rpcPartyInvite);
  initializer.registerRpc('party_join', rpcPartyJoin);
  initializer.registerRpc('party_decline', rpcPartyDecline);
  initializer.registerRpc('party_leave', rpcPartyLeave);
  initializer.registerRpc('party_kick', rpcPartyKick);
  initializer.registerRpc('trade_get', rpcTradeGet);
  initializer.registerRpc('trade_open', rpcTradeOpen);
  initializer.registerRpc('trade_offer', rpcTradeOffer);
  initializer.registerRpc('trade_confirm', rpcTradeConfirm);
  initializer.registerRpc('trade_cancel', rpcTradeCancel);
  initializer.registerRpc('shops_here', rpcShopsHere);
  initializer.registerRpc('shop_trade', rpcShopTrade);
  initializer.registerRpc('admin_event_list', rpcAdminEventList);
  initializer.registerRpc('admin_event_upsert', rpcAdminEventUpsert);
  initializer.registerRpc('admin_event_delete', rpcAdminEventDelete);
  initializer.registerRpc('admin_shop_list', rpcAdminShopList);
  initializer.registerRpc('admin_shop_upsert', rpcAdminShopUpsert);
  initializer.registerRpc('admin_shop_delete', rpcAdminShopDelete);
  initializer.registerRpc('npcs_nearby', rpcNpcsNearby);
  initializer.registerRpc('npc_talk', rpcNpcTalk);
  initializer.registerRpc('admin_npc_list', rpcAdminNpcList);
  initializer.registerRpc('admin_npc_upsert', rpcAdminNpcUpsert);
  initializer.registerRpc('admin_npc_delete', rpcAdminNpcDelete);
  initializer.registerRpc('admin_npc_test', rpcAdminNpcTest);
  initializer.registerRpc('admin_npc_turns', rpcAdminNpcTurns);
  initializer.registerRpc('finale_get', rpcFinaleGet);
  initializer.registerRpc('finale_answer', rpcFinaleAnswer);
  initializer.registerRpc('admin_finale_tick', rpcAdminFinaleTick);
  initializer.registerRpc('admin_finale_get', rpcAdminFinaleGet);
  initializer.registerRpc('admin_quiz_list', rpcAdminQuizList);
  initializer.registerRpc('admin_quiz_set', rpcAdminQuizSet);
  initializer.registerRpc('admin_claim_set', rpcAdminClaimSet);
  initializer.registerRpc('admin_exclusion_set', rpcAdminExclusionSet);
  initializer.registerRpc('partner_home', rpcPartnerHome);
  initializer.registerRpc('admin_partner_list', rpcAdminPartnerList);
  initializer.registerRpc('admin_partner_upsert', rpcAdminPartnerUpsert);
  initializer.registerRpc('admin_partner_delete', rpcAdminPartnerDelete);
  initializer.registerRpc('admin_partner_login', rpcAdminPartnerLogin);
  initializer.registerRpc('admin_report_list', rpcAdminReportList);
  initializer.registerRpc('admin_report_resolve', rpcAdminReportResolve);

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
