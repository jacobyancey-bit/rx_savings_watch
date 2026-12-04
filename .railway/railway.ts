import { defineRailway, github, project, service, volume } from "railway/iac";

// Railway infrastructure-as-code for the Rx Savings Watch server (replaces railway.json).
// Preview with `railway config plan`; apply with `railway config apply`.
// Variables (Stripe keys, DB_PATH, ...) stay managed in the Railway dashboard, never here.

// This repository manages only its own resources in the environment. Other
// repositories export their own partial name.
// See https://docs.railway.com/infrastructure-as-code#multi-repo-projects
export const partial = "rx-savings-server";

export default defineRailway(() => {
  // SQLite database lives here (DB_PATH=/app/data/rx_savings.db). Must stay declared and
  // mounted, or apply would detach it from the service.
  const rxSavingsData = volume("rx-savings-data", { region: "sfo", sizeMB: 5000 });

  const rxSavingsServer = service("rx-savings-server", {
    source: github("jacobyancey-bit/rx_savings_watch", { branch: "main", checkSuites: true }),
    build: {
      buildEnvironment: "V3",
      builder: "DOCKERFILE",
      dockerfilePath: "Dockerfile",
      // Root Dockerfile builds the Flutter web app + Node server, so app changes must redeploy too.
      watchPatterns: [
        "Dockerfile",
        ".dockerignore",
        ".railway/**",
        "server/**",
        "app/lib/**",
        "app/web/**",
        "app/assets/**",
        "app/pubspec.yaml",
        "app/pubspec.lock",
      ],
    },
    deploy: {
      restartPolicyType: "ON_FAILURE",
      restartPolicyMaxRetries: 5,
    },
    healthcheck: "/health",
    healthcheckTimeout: 120,
    replicas: { "sfo": 1 },
    domains: [{ domain: "rx.dangling-dice-studios.com", port: 3000 }],
    volumeMounts: { "/app/data": rxSavingsData },
  });

  return project("rx-savings-watch", {
    variables: { managed: false },
    resources: [rxSavingsData, rxSavingsServer],
  });
});
