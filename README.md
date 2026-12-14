# easyTrainer mobile releases

This project builds and delivers easyTrainer and its branded variants. The dispatch-only workflow pairs the Android app with Wear OS on Linux, and the iOS app with Apple Watch and widgets on macOS.

Each run accepts a release UUID, platform and optional opaque signing profile. The release service pins one protected source revision across a batch. The runner checks branch ancestry, claims the job, prepares the signed packages and verifies the release again before delivery. Only the store can confirm public availability.

## Operation

Only trusted maintainers should have write access. Protect the release branch, restrict the mobile environments to that branch and keep debug tracing off. Run on ephemeral hosted runners. Keep the private source, credentials, store data and signed packages outside this repository. Never enable pull request execution with production credentials. The public workflow stays inactive until the maintainers enable it and provide the protected environments.

## Local checks

To test the tooling with synthetic data use Node 24 and Git.

```sh
node --test automation/mobile-runner/runner.test.mjs
```

The project's private operations guide contains the setup steps. Release workflow changes must be reviewed together with the corresponding protected source changes.
