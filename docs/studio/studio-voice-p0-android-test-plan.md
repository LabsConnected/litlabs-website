# Studio voice P0 — real Android test plan (microphone, playback, interruption, retry, recovery)

Date: 2026-12-20
Branch: `fix/studio-voice-p0-20261220` (PR #1342)
Status: prepared; not yet run — no Android device was connected (`adb devices` listed none).

Constraints for this run:

- Real device audio only. No simulated success, no mocked microphone, no mocked playback.
- No paid fallback. If a provider fails, the UI must say so and must not silently use a paid lane.
- Stable CLI `65284ccfa` stays frozen. Do not change or upgrade it for this test.
- No merge and no production deployment without explicit approval. Use a preview/staging URL approved for the test.

## 1. Device and build setup

1. Connect an Android phone by USB. Enable Developer options → USB debugging.
2. Confirm the device is visible:

   ```bash
   adb devices
   ```

   Expected: one device listed as `device`, not `unauthorized` or `offline`.
3. Use a staging/preview URL from this PR once one exists and is approved. Do not point the test at production without approval.
4. Open the URL in Android Chrome (or the installed LiTT Android build if one is provided).
5. Sign in. Open `/settings?section=voice-camera` once and allow microphone permission.
6. In **Settings → Voice**:
   - Confirm the six voice tiles are present and Andrew is selected by default.
   - Turn **Spoken replies** on.
   - Tap Andrew and Natasha to hear each preview through the phone speaker.
7. Start a clean capture session in a second terminal:

   ```bash
   mkdir -p evidence/studio-voice-p0-android-20261220
   adb logcat -c
   adb logcat -v time | grep -Ei "MobileDiag|messages-route|voice|TTS|speech|Chrome" \
     > evidence/studio-voice-p0-android-20261220/logcat.txt &
   adb shell screenrecord --time-limit 180 /sdcard/voice-p0.mp4 &
   ```

8. On the phone, open `/studio` and open the LiTT chat sheet. Use a conversation with at least 12 messages so scroll and visibility are visible.

## 2. Microphone readiness and listening

1. Look at the closed composer orb. Confirm it is compact and sits inside the control row without pushing Send off screen.
2. Tap the composer orb to open the live voice conversation strip.
   - Confirm the strip is compact (one short row, 64px orb) and the chat remains visible above it.
   - Confirm there is **no** voice preset picker inside the strip. The link must read “Change voice in Settings → Voice”.
3. Watch the status while permission/connection starts:
   - It must show **Connecting…**, not **Listening**, until the microphone is actually ready.
   - When ready, it changes to **Listening — talk whenever you're ready**.
4. Say: “hey what’s up”.
   - Expected: the turn is sent through the free simple-chat lane. No execution job, no work log, no build steps.
   - Expected: the reply is spoken aloud through the phone speaker (because Spoken replies is on in Settings → Voice).
5. Deny microphone permission in a fresh tab (or revoke it in Chrome site settings), then tap the orb again.
   - Expected: one understandable failure message. No stuck “Listening”. No duplicate error banners.
   - Grant permission, tap Retry, confirm listening recovers.

Pass criteria: real mic permission drives Connecting → Listening; greeting produces a spoken conversational reply with no work log; only one status/error surface is visible.

## 3. Playback and voice authority

1. In Settings → Voice, select **Andrew**. Return to Studio and start a voice conversation. Ask: “what’s up?”
   - Expected: the reply is actually audible; **Speaking** appears only when audio playback starts and clears when audio ends.
2. End the session. Go back to Settings → Voice, select **Natasha**, preview it, return to Studio, and repeat.
   - Expected: the session speaks with Natasha. A stale raw browser voice pick must not override the named preset.
3. With Spoken replies off, send a spoken turn.
   - Expected: no assistant audio plays; state does not claim Speaking.

Pass criteria: playback is real audio from the phone speaker; the selected preset is the voice used; Speaking reflects actual audio start/end.

## 4. Interruption

1. Start a voice conversation and ask a question that produces a long spoken reply.
2. While LiTT is speaking, tap the composer **Stop speaking** control (or the orb interrupt/stop control on the mic during speech).
   - Expected: audio stops immediately. The state leaves Speaking.
   - Expected: no second overlapping speech starts.
3. While LiTT is speaking, tap the microphone/orb control to jump back in and speak.
   - Expected: assistant audio stops, the mic returns to Connecting then Listening, and a new turn can be spoken.
4. Start dictation with the mic button, stop it, and confirm the draft lands in the composer without auto-sending when Auto-send is off.

Pass criteria: interrupt stops audio reliably; no duplicate sessions; returning to listening is truthful.

## 5. Retry and recovery

1. Put the phone in airplane mode or turn off Wi-Fi/mobile data after the chat is already open. Send a voice turn.
   - Expected: one understandable error in the composer status header (not a second banner elsewhere). The failed words are remembered.
2. Turn network back on. Tap **Retry** in the status header.
   - Expected: Retry resubmits the same failed turn even if the composer box is empty.
   - Expected: on success, the stale error clears. A fresh reply appears (and is spoken if Spoken replies is on).
3. Repeat a failure, then dismiss the error with × and send a different typed message successfully.
   - Expected: no stale failure remains; new message works.
4. Force-stop the app or close/reopen the tab after a failure, return to the conversation, and start voice again.
   - Expected: no pinned old error, mic starts cleanly, and a new turn works.
5. End the session with **End**, then check the Android status bar / Chrome microphone indicator.
   - Expected: microphone is released. Reopening the orb starts a new session without two orbs or two error handlers.

Pass criteria: Retry works after voice failures, stale errors clear on recovery, one error surface only, mic releases on End.

## 6. Layout, visibility, and scroll

1. In a long conversation, scroll up to read an older message. Note the visible message.
2. Open the voice orb strip, hide it to the mini orb, and restore it. Close it with End.
   - Expected: the older message stays visible; the view does not jump to the bottom or shift unexpectedly.
3. Scroll to the bottom (latest message). Open the orb strip and hide/restore it.
   - Expected: the bottom message stays visible as the composer grows/shrinks.
4. Type several lines in the composer until the textarea grows, then clear it.
   - Expected: the transcript compensates without losing the reading position.
5. Open the Android keyboard while the composer is focused.
   - Expected: the sheet stays above the keyboard and the chat does not jump behind it.
6. Confirm the orb panel and mini orb fit within a 360px-wide viewport and do not overlap the chat messages.
7. Confirm no voice preset widgets exist in Studio (orb strip, reply sheet, or header). Voice selection must exist only at Settings → Voice.

Pass criteria: chat stays visible, scroll position is preserved (pinned or reading), and there is no visible layout jump during orb/composer size changes.

## 7. Evidence to attach

Add to `evidence/studio-voice-p0-android-20261220/`:

- `logcat.txt` with timestamps around each test.
- `voice-p0.mp4` screen recording.
- Screenshots: Settings → Voice (six presets + Andrew selected), compact orb strip open, failure with one error, recovery after Retry, interruption.
- A short `RESULTS.md` with device model, Android version, Chrome version, staging build/commit, pass/fail for sections 2–6, and any failure text verbatim.

Commands to pull evidence:

```bash
adb pull /sdcard/voice-p0.mp4 evidence/studio-voice-p0-android-20261220/
adb exec-out screencap -p > evidence/studio-voice-p0-android-20261220/screen.png
```

## 8. Known limits before this run

- The automated suites and Edge neural audio synthesis were verified on desktop. Real Android microphone capture, speaker playback, interruption, retry/recovery, and layout are not yet verified until this plan is run on a connected device.
- No paid fallback is expected. If a provider failure happens during the run, report the exact provider error and do not work around it with a paid model.
