# Reader settings emulator test

The test starts each unmodified X4 Pro firmware in `eink-qemu`, changes one
setting on the reader screen, verifies it in the app's production
`ReaderSettings` component, changes another setting there, and verifies the
result on the reader screen. It covers CrossPoint, CrossInk, and Witch. Each
firmware gets a separate card and flash image. Screenshots and the emulator's
step log are saved in the evidence directory printed by the runner.

From `app/`:

```sh
EINK_QEMU_ROOT=/Users/jpayne/src/eink-qemu npm run test:reader-emulator
```

Requirements: the three `*-x4pro.bin` files at `EINK_QEMU_ROOT`, its release
CLI and QEMU bundle under `eink-qemu/desktop/target/release/`, installed app
dependencies, and Google Chrome. `EINK_QEMU_CLI` overrides the CLI path.
`READER_TEST_ONLY=CrossInk` runs one firmware; `READER_TEST_OUT`,
`READER_TEST_PORT`, and `READER_TEST_WEB_PORT` override the evidence directory
and local ports.

The runner uses QEMU's NAT Wi-Fi and forwards the reader's port 80 to
`127.0.0.1:18080`; it joins `PICSimLabWifi` inside the emulator. No host bridge
is required. On this Mac, the manual `socket_vmnet` bridge showed only one or
zero simulated access points and the reader could not join; NAT listed all
three and completed both directions. The browser proxy forwards the app's
real `/api/settings` requests to that local reader port. The test exercises
the production settings screen and device API, but it does not launch the
native iPad container or test its Tauri HTTP transport. The existing signed
iPhone/iPad device archive in this checkout reports “incorrect executable
format” when opened directly on macOS; a Mac-compatible build or iPad
simulator target would be needed for a native container test.

Settings used:

| Firmware | Change on emulator | Change in app |
| --- | --- | --- |
| CrossPoint | Quick Resume on Auto-Sleep: on | Restore Light on Wake: off |
| CrossInk | Dark Mode: on | Refresh Frequency: 10 Pages |
| Witch | Quick Resume on Timeout: on | Show Busy Indicator: off |

CrossInk sleeps after initial USB power; the runner presses Power and closes
its first-run What's New screen. The emulator screenshots prove the screen
positions used in the test. API values and the app controls are asserted as
well, so a screen redraw alone cannot pass the round trip.
