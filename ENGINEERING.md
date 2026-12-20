# From couch co-op to a tuned Tizen client

## Why this exists

The original goal was modest: play offline console games together on a living-room TV without moving the console or disconnecting an existing recording setup. The workstation could already capture HDMI gameplay, but a capture preview is not a complete low-latency playback system. Early wireless tests exposed freezes, intermittent audio, missing dialogue and a soft image on a large display. Rather than treating every symptom as a GPU problem, the investigation separated the pipeline into stages.

Console HDMI -> capture -> GPU presentation -> Sunshine hardware encode -> LAN -> Moonlight Tizen receive/decode -> TV presentation and audio.

Native PC games can omit the capture stage. OBS projection was considered but deliberately bypassed for the low-latency path. The capture and enhancement tools are external to this fork; their code, configurations and binaries are not included.

## Engineering progression

| Stage | Result and lesson |
| --- | --- |
| Initial client and capture, Dec 2026 | Pairing and PC desktop streaming worked; gameplay exposed intermittent freezes, audio artifacts and noticeable delay. The cause was not yet isolated. |
| Direct capture and 1080p60 baseline | A direct 1080p60 capture/render path avoided OBS projection. Disabling enhancement reduced processing and improved the subjective experience. |
| Virtual display and GPU enhancement | A separate display allowed the host to stream 4K without changing the physical monitor. 1080p input remained the source; upscale was not native detail. Higher-quality encode and AI enhancement were deliberately treated as separate experimental variables. |
| Casual vs experimental profiles | A 1080p60/20 Mbps AV1 P1 host baseline and a 4K60/35 Mbps enhanced profile were saved separately. The former reduced workload and complexity. |
| Wired tests and client investigation | Ethernet changed the network conditions but did not eliminate every client-side failure. A 100 Mbps TV link and burst-related symptoms motivated further delivery and frame-pacing tests. |
| Tuned v2.0.1 | A credited fork of final upstream v2.0.0 added a separate stereo audio playback path, arrival-based frame pacing, additional diagnostics, and settings/session fixes. The original client remained installed. |

## Evidence, and what it does not establish

These measurements come from an individual development setup, not a statistically controlled comparison across devices.

| Measurement | Observed/reported result | Scope |
| --- | --- | --- |
| Casual host encoding | 1080p AV1 P1, approximately 60 fps, 224-228 microseconds average encoder latency in sampled NVENC telemetry; 3% encoder utilization and 7-10% GPU utilization | Live host checks; not TV decode or end-to-end latency. |
| Host upscaling cost | Medium 1.23 ms; Ultra 3.84 ms | Short GPU-stage samples at 4K output, not an identical-frame benchmark. |
| Experimental host encode | 4K AV1 P3 established with 35 Mbps configured cap | Confirms host stream configuration, not fidelity or client display FPS. |
| Tuned audio comparison | Original scheduler/100 ms buffer: about 135 ms buffered, 4 interruptions in 80 s. AudioWorklet/50 ms buffer: about 75 ms buffered, no interruptions in 270 s. | Single reported 4K60 HEVC 35 Mbps runs; backend and buffer changed together; neither is a glass-to-glass latency measurement. |
| Simulated frame stall | 150 ms input stall, up to 142 ms residual delay in previous pacing vs no residual delay in new pacing | Simulation, not physical TV or controller latency. |
| Wired network workaround | 20 Mbps worked; temporary host link at 100 Mbps enabled a reported 35 Mbps loss-free run | One setup; not a universal recommendation or proof of the root cause. |

The host measurements above predate the final tuned client. They explain the project's constraints, **not** improvements caused by the fork. The current client does not make a 1080p capture into native 4K or add GPU enhancement. The 4K audio comparison used HEVC; do not generalize it to 4K AV1 on this or other TV models.

## Reproduce the qualification

1. Keep a working upstream client and normal LAN-only Sunshine pairing. Use your own certificates and host details.
2. Start with 1080p60, 20 Mbps, stereo, SDR and a supported hardware-decoded codec. Record the actual codec, effective resolution, link speed, host encoder preset and TV model/OS.
3. Play a repeatable synthetic motion/audio fixture or the same gameplay segment. Test static text, fast motion, dialogue, reconnect and stream termination. Keep display processing, input/controller path and host settings the same.
4. Compare upstream and tuned client with identical resolution, codec, bitrate, audio backend/buffer and test duration before changing one variable at a time. If measuring a whole upgraded setup, label it a system comparison, not a client-only A/B.
5. Record frame-arrival percentiles, video queue/backlog, audio buffer and discontinuities, disconnects and host encoder timing. Use the same overlay setting across both clients. Test multiple runs and longer sessions; short runs can hide intermittent stalls.
6. For actual input-to-photon latency, use a high-frame-rate camera capturing the input indication and TV response together (or an equivalent calibrated method). Encoder latency and audio buffer depth are not substitutes.
7. Increase resolution and bitrate only once a baseline is stable. Retain the last working settings, and report failures, not only best runs.

## Remaining limits

- Only one TV model has been tested; hardware decode and AudioWorklet support differ by model and firmware.
- Long-duration, fast-motion gameplay, controlled end-to-end latency, broader codec coverage and dialogue across different host/audio layouts still need qualification.
- No formal perceptual or objective image-quality A/B passed; the client cannot restore source detail lost before encoding.
- The source tests cover selected pacing, audio-ring, messaging and platform behavior; they do not validate the full TV hardware/network pipeline.
- This is a small experimental community fork, not an official Moonlight, Samsung, NVIDIA or Sunshine product. No public signed binary, ongoing support commitment or compatibility guarantee is implied.

## Credits and release boundary

The work builds on BrightCraft's Moonlight Tizen, its upstream Moonlight projects and contributors. Original notices and license are retained. The public component is the standalone TV client and its tests; private workstation automation, addresses, certificates, recordings, proprietary enhancements, and host configurations are outside its scope.

### Source release checklist

- Preserve upstream history, license, notices and dependency attribution.
- Review the complete proposed public tree and new history for credentials, device identifiers, machine-specific paths and private artifacts. Do not publish local diagnostic captures or signed packages from a personal workstation.
- Publish to an independent fork, not the upstream repository. The inherited workflows and Dependabot configuration are archived under `docs/upstream-automation/`, outside their active GitHub configuration paths; they are retained for reference but should not be enabled without a separate review.
- Re-run `node --test tools/tests/*.test.js` on the exact source to be released (the local candidate passed 30/30 on Node 22.22.3).
- Verify a clean build in a neutral environment before distributing any binary; use the correct fork-specific package and update identity and retain corresponding source. Until that is done, distribute source only.
- Label the release experimental, list the single tested TV model, and avoid universal compatibility, native-4K or end-to-end latency claims.
