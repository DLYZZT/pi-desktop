// HostManager passes only the Desktop-specific values as arguments. Inheriting
// the native environment preserves empty values (notably Git's helper reset).
const [userData, desktopVersion] = process.argv.slice(2);
if (userData) process.env.PI_DESKTOP_USER_DATA = userData;
if (desktopVersion) process.env.PI_DESKTOP_VERSION = desktopVersion;
process.env.PI_AGENT_HOST = "1";
delete process.env.ELECTRON_RUN_AS_NODE;

export {};
