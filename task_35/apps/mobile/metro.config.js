const { getDefaultConfig } = require("expo/metro-config");
const path = require("path");

const projectRoot = __dirname;
const workspaceRoot = path.resolve(projectRoot, "../..");

const config = getDefaultConfig(projectRoot);

config.watchFolders = [workspaceRoot];
config.resolver.nodeModulesPaths = [
  path.resolve(projectRoot, "node_modules"),
  path.resolve(workspaceRoot, "node_modules"),
];
// Keep entry resolution relative to the app folder, not the workspace root
// (the workspace root has no index.ts, which breaks export:embed).
config.server = { ...config.server, unstable_serverRoot: projectRoot };

module.exports = config;
