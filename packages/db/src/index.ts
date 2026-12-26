/**
 * What this package hands out.
 *
 * Named rather than a star, because one thing in here must NOT leave: the
 * service-role client, which has BYPASSRLS. Org scoping is done in code, so a
 * caller holding that client holds every tenant's data. It is exported inside
 * the package for the session store and stops there.
 */
export {
  userClient,
  withOrg,
  allOrgIds,
  orgForMessagingService,
  orgForTwilioAccount,
  registeredAgents,
  orgsWaitingForApproval,
  lastModelRun,
  OrgDb,
  type RegisteredAgent,
} from './client.js';
export {
  readSession,
  writeSession,
  deleteSession,
  sweepSessions,
  type StoredSession,
} from './sessions.js';
