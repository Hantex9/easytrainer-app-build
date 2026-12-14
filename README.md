# easyTrainer mobile releases

This project builds and delivers easyTrainer and its branded variants. The dispatch-only workflow pairs the Android app with Wear OS on Linux, and the iOS app with Apple Watch and widgets on macOS.

Each run accepts a release UUID, platform and optional opaque signing profile. The release service pins one protected source revision across a batch. The runner checks branch ancestry, claims the job, prepares the signed packages and verifies the release again before delivery. Only the store can confirm public availability.

The build job signs once and stores an encrypted Actions artifact for seven days. The submission job retrieves that artifact by ID and verifies it against the original run and source revision. If delivery fails, check the store first, then choose **Re-run failed jobs** on the same run to retry submission without rebuilding. Manual delivery stops after the build job. Test suites run locally, outside release jobs.

## Operation

Only trusted maintainers should have write access. Protect the release branch, restrict the mobile environments to that branch and keep debug tracing off. Run on ephemeral hosted runners. Never publish source code, credentials, store data or signed packages in plaintext here. Anyone with read access can download workflow artifacts. Never enable pull request execution with production credentials. The public workflow stays inactive until the maintainers enable it and provide the protected environments.

## Local checks

To test the tooling with synthetic data use Node 24 and Git.

```sh
node --test automation/mobile-runner/runner.test.mjs
```

The project's private operations guide contains the setup steps. Release workflow changes must be reviewed together with the corresponding protected source changes.
