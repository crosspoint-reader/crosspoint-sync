import { defineRailway, github, project, service, volume } from "railway/iac";
// This repository manages only its own resources in the environment. Other
// repositories export their own partial name.
// See https://docs.railway.com/infrastructure-as-code#multi-repo-projects
export const partial = "crosspoint-sync";
export default defineRailway(() => {
  // Holds the production SQLite database (/data/crosspoint.db). Never remove.
  const data = volume("crosspoint-sync-volume", { region: "europe-west4-drams3a", sizeMB: 50000, alerts: { usage: { "80": {}, "95": {}, "100": {} } } });
  const crosspointSync = service("crosspoint-sync", {
    source: github("crosspoint-reader/crosspoint-sync", { branch: "main", checkSuites: false }),
    build: { buildEnvironment: "V3", builder: "DOCKERFILE", watchPatterns: ["src/**", "migrations/**", "assets/**", "extension/**", "package.json", "package-lock.json", "tsconfig.json", "Dockerfile", ".dockerignore", ".railway/**", "app/src/**", "app/public/**", "app/index.html", "app/vite.config.js", "app/package.json", "app/package-lock.json"] },
    replicas: { "europe-west4-drams3a": 1 },
    domains: ["sync.crosspointreader.com"],
    volumeMounts: { "/data": data },
  });

  return project("crosspoint-sync", {
    variables: { managed: false },
    resources: [crosspointSync, data],
  });
});
