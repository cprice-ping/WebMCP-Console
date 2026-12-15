// Re-exports from the shared PingOne Admin SDK.
// Local aliases preserve the existing names used throughout this app.
export {
  createApplicationGrant,
  createEnvironment,
  createOidcWebApp,
  createPopulation,
  createUser,
  deleteUserDevice,
  getApplication,
  getUser as readUserById,
  listApplications as readAllApplications,
  listAuditActivities as readAuditActivities,
  listEnvironments as readAllEnvironments,
  listPopulations,
  listResources as readAllResources,
  listResourceScopes as readResourceScopes,
  listUserDevices,
  listUsers as readAllUsers,
  setUserEnabled,
  updateApplication
} from "@pingone/admin-sdk/admin";
