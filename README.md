# easyTrainer mobile releases

This project builds and delivers easyTrainer and its branded variants. The dispatch-only workflow pairs the Android app with Wear OS on Linux, and the iOS app with Apple Watch and widgets on macOS.

Each run accepts a release UUID, platform and optional opaque signing profile. The release service pins one protected source revision across a batch. The runner checks branch ancestry, claims the job, prepares the signed packages and verifies the release again before delivery. Only the store can confirm public availability.

The build job signs once and stores an encrypted Actions artifact for seven days. The submission job retrieves that artifact by ID and verifies it against the original run and source revision. If delivery fails, check the store first, then choose **Re-run failed jobs** on the same run to retry submission without rebuilding. Manual delivery stops after the build job. Test suites run locally, outside release jobs.

After the release claim, the `play_delivery` step reads the Android delivery mode locally. Updates use the Google Play API. Updates, artifact-only builds and manual first uploads skip the Chrome session step entirely. The workflow confirms storage only after Actions returns an artifact ID for the encrypted packages.

Set `MOBILE_DELIVERY=play_explicit_review` and `MOBILE_AUTO_PUBLISH=false` to keep artifact-only builds as the default and allow explicit Android production review requests. This policy excludes internal testing. Set `PLAY_FIRST_DRAFT_ONLY=true` for drafts, or `false` for automatic submission of authorized first releases. Signed packages retain their original delivery settings across jobs. A first submission can become public upon Google approval under [standard publishing](https://support.google.com/googleplay/android-developer/answer/9859654). The connector checks Play and requires a receipt for both releases.

Updates use Fastlane after a confirmed public release. With this policy, set `PLAY_MANAGED_PUBLISHING=true` only after enabling managed publishing for updates in Play Console. This setting does not affect first releases.

For automated first Android uploads, configure `PLAY_FIRST_UPLOAD_URL`, `PLAY_FIRST_SESSION_TOKEN` and `PLAY_FIRST_UPLOAD_TOKEN` in the protected Android environment. Use two different random tokens of at least 48 characters each. Only `play_preflight` receives the session token, before installing build dependencies. Only the submission job receives the upload token. An older pinned revision missing the check cannot perform an automatic first upload.

For both generic and branded first releases, only `submit` checks out the private Play worker. It verifies the signed pair locally and requests a fresh session over HTTPS using both the upload token and the portal’s signed, attempt-specific approval. After a successful check on the login host, the runner imports the session in a fresh Chrome context and verifies the developer account before making any changes. The login host retains the journal and receipts. No first-release AAB is sent there. Keep the session out of Actions variables, caches, artifacts and logs. A runner holding this session has the privileges of the dedicated Google account. Use trusted ephemeral runners only.

If sign-in is required, use **Sign in to Google** on the private superadmin dashboard to sign in directly with Google in the service’s dedicated Chrome profile. Close the Chrome window to trigger a fresh check. The runner waits up to five minutes for sign-in. Never enter Google credentials or verification codes in Actions or the dashboard.

If the check fails, the workflow reports `play_session` to the dashboard and stops before building, signing or storing any package. Check the private dashboard and workflow step, restore access or correct the service configuration, then request a new Android build. Verify the new build numbers in the per-app authorization.

If the session expires after signing and the service confirms that neither upload started, renew the session and use **Re-run failed jobs** on the original run. The same retry is available for a confirmed IARC terms pause before either upload. Record the owner’s decision separately for that app before retrying. An uncertain receipt still requires checking both uploads in Play Console before proceeding. An explicit request to regenerate an editable first draft uses the same isolated browser flow. For a new pair the submission job obtains a short-lived `play-rebuild` approval from the portal. Keep the signing key on the private servers. A `retryResume` receipt fails the submission job so the dashboard can retry it with the original signed packages. The service rechecks the private journal and both releases before reporting success.

A single-app review request can target an already submitted phone and Wear OS pair. The protected configuration pins the previous phone version code. Direct Fastlane checks both tracks and validates both new bundles before committing a replacement. Google Play can include all other pending changes for that app. The first release keeps standard publishing. Updates retain the configured publishing policy. This operation requires the direct service account path.

For direct Fastlane updates, set the protected Android secret `PLAY_SERVICE_ACCOUNT_JSON` and leave `PLAY_UPDATE_TOKEN` unset. Set the optional environment variable `PLAY_PACKAGE_PREFIX` to a shared public namespace such as `org.example`, without a trailing dot or wildcard. Only packages under `org.example.` are then accepted. The runner checks the prefix before accessing Chrome, again before signing, and again against the restored package before submission. A prefix cannot replace per-package permissions in Play Console.

For production review, the protected submission job checks the registered Play access receipt before a direct update. The private publisher performs the same check locally. On iOS, main apps in the easyTrainer namespace use the shared demo pair and private instructions for both initial submissions and updates. Keep these fields in the protected iOS environment. Never include them in public release notes or artifacts.

If configured instead, `PLAY_UPDATE_TOKEN` selects the private publisher for all updates on the same endpoint. The runner requests a signed, short-lived authorization from the release API before sending the two packages. The publisher runs the shared Fastlane delivery code with its own Google authorization. Keep personal OAuth credentials on the publisher. The runner never falls back to another identity on failure.

The Italian progress messages identify completed steps and outstanding work. Direct Fastlane updates report fixed events over a separate pipe. Raw Fastlane output stays hidden. Encryption, storage, acceptance by the release service and store availability are separate events. Use the private dashboard to investigate a suspension or an uncertain receipt.

## Operation

Only trusted maintainers should have write access. Protect the release branch, restrict the mobile environments to that branch and keep debug tracing off. Run on ephemeral hosted runners. Never publish source code, credentials, store data or signed packages in plaintext here. Anyone with read access can download workflow artifacts. Never enable pull request execution with production credentials. The public workflow stays inactive until the maintainers enable it and provide the protected environments.

## Local checks

To test the tooling with synthetic data use Node 24 and Git.

```sh
node --test automation/mobile-runner/runner.test.mjs
```

The project's private operations guide contains the setup steps. Release workflow changes must be reviewed together with the corresponding protected source changes.
