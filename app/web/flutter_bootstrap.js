{{flutter_js}}
{{flutter_build_config}}

// Run the app inside #rx-app so the static landing section above it stays on the page.
_flutter.loader.load({
  serviceWorkerSettings: {
    serviceWorkerVersion: {{flutter_service_worker_version}},
  },
  onEntrypointLoaded: async function (engineInitializer) {
    const appRunner = await engineInitializer.initializeEngine({
      hostElement: document.getElementById('rx-app'),
    });
    await appRunner.runApp();
  },
});
