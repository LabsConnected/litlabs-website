/**
 * LiveKitAudioTransport — browser-side LiveKit client that replaces the
 * Gemini Live WebSocket as the realtime audio transport for LiTT.
 *
 * Architecture (hybrid):
 *   Browser → LiveKit room (WebRTC) → LiTT Agent Worker (server-side)
 *   Agent Worker handles STT → LLM → TTS → sends audio back to room
 *   Browser receives assistant audio + data channel events
 *
 * The controller's state machine, vision, tools, and memory stay.
 * Only the audio transport layer changes.
 *
 * Events received via LiveKit data channel (from Agent Worker):
 *   { type: "user_transcript.delta", text }
 *   { type: "user_transcript.completed", text }
 *   { type: "assistant_transcript.delta", text }
 *   { type: "assistant_transcript.completed", text }
 *   { type: "agent.thinking" }
 *   { type: "agent.speaking" }
 *   { type: "agent.idle" }
 *   { type: "tool.call", name, args, callId }
 *   { type: "tool.result", name, callId, result }
 *
 * @see src/lib/litt/live/LiTTRealtimeSessionController.ts
 * @see terminal-server/livekit-agent.ts
 */

import {
  Room,
  RoomEvent,
  Track,
  LocalParticipant,
  RemoteParticipant,
  RemoteTrackPublication,
  RemoteTrack,
  Participant,
  ParticipantKind,
  DataPacket_Kind,
  type ConnectionQuality,
} from "livekit-client";

// ─── Types ──────────────────────────────────────────────────────────────────

export type TransportState =
  | "disconnected"
  | "connecting"
  | "connected"
  | "reconnecting"
  | "error";

export type AgentState = "idle" | "thinking" | "speaking";

export interface LiveKitTransportConfig {
  /**
   * Omit when the caller doesn't know the authenticated userId yet — the
   * server derives the authoritative room name from the session instead.
   * A guessed name (e.g. an "anon" placeholder) would be rejected by the
   * server's ownership check since it wouldn't match the real session.
   */
  roomName?: string;
  agentId?: string;
  instructions?: string;
  voice?: string;
}

export interface LiveKitTransportEvents {
  onStateChange: (state: TransportState) => void;
  onAgentStateChange: (state: AgentState) => void;
  onUserTranscriptDelta: (text: string) => void;
  onUserTranscriptComplete: (text: string) => void;
  onAssistantTranscriptDelta: (text: string) => void;
  onAssistantTranscriptComplete: (text: string) => void;
  onToolCall: (call: { name: string; args: Record<string, unknown>; callId: string }) => void;
  onToolResult: (result: { name: string; callId: string; result: unknown }) => void;
  onError: (error: { code: string; message: string; retryable: boolean }) => void;
  onConnectionQualityChange: (quality: ConnectionQuality) => void;
  /** Fired when the microphone track is actually published to LiveKit. */
  onMicrophonePublished: () => void;
  /** Fired when a LiTT agent worker (ParticipantKind.AGENT) joins the room. */
  onAgentJoined: () => void;
}

// ─── Transport ──────────────────────────────────────────────────────────────

export class LiveKitAudioTransport {
  private room: Room | null = null;
  private audioEl: HTMLAudioElement | null = null;
  private state: TransportState = "disconnected";
  private agentState: AgentState = "idle";
  private config: LiveKitTransportConfig | null = null;
  private events: Partial<LiveKitTransportEvents> = {};
  private reconnectAttempts = 0;
  private isIntentionalDisconnect = false;
  /** True only after a Track.Source.Microphone publication is verified. */
  private micPublished = false;
  /** True only after a ParticipantKind.AGENT participant is in the room. */
  private agentJoined = false;

  // ─── Event handler registration ───────────────────────────────────────

  on(events: Partial<LiveKitTransportEvents>): void {
    this.events = { ...this.events, ...events };
  }

  getState(): TransportState {
    return this.state;
  }

  getAgentState(): AgentState {
    return this.agentState;
  }

  /** True only if the microphone track is actually published to LiveKit. */
  isMicrophonePublished(): boolean {
    return this.micPublished;
  }

  /** True only if a LiTT agent worker (ParticipantKind.AGENT) is in the room. */
  isAgentJoined(): boolean {
    return this.agentJoined;
  }

  // ─── Connection ───────────────────────────────────────────────────────

  async connect(config: LiveKitTransportConfig): Promise<void> {
    if (this.state === "connected" || this.state === "connecting") return;
    this.config = config;
    this.isIntentionalDisconnect = false;
    this.setState("connecting");

    try {
      // 1. Get token from our server
      const tokenRes = await fetch("/api/voice/livekit-token", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({
          roomName: config.roomName,
          agentId: config.agentId,
          instructions: config.instructions,
          voice: config.voice,
        }),
      });

      if (!tokenRes.ok) {
        const body = await tokenRes.json().catch(() => ({}));
        this.emitError("token_request_failed", body.error || `Token request failed (${tokenRes.status})`, tokenRes.status >= 500);
        this.setState("error");
        return;
      }

      const { token, url } = await tokenRes.json() as { token: string; url: string; roomName: string };

      // 2. Create LiveKit room and connect
      this.room = new Room({
        adaptiveStream: true,
        dynacast: true,
        audioCaptureDefaults: {
          noiseSuppression: true,
          echoCancellation: true,
          autoGainControl: true,
        },
      });

      this.setupRoomEvents();

      // 3. Connect to the room
      await this.room.connect(url, token, {
        autoSubscribe: true,
      });

      // 4. Publish microphone through LiveKit — LiveKit is the SINGLE owner
      //    of microphone audio. Do NOT call getUserMedia separately.
      //    setMicrophoneEnabled(true) acquires + publishes the mic track.
      try {
        await this.room.localParticipant.setMicrophoneEnabled(true);

        // Verify the microphone track was actually published
        const publication = this.room.localParticipant.getTrackPublication(
          Track.Source.Microphone,
        );

        if (!publication?.track) {
          throw new Error("LiveKit microphone was not published");
        }

        this.micPublished = true;
        this.events.onMicrophonePublished?.();
      } catch (err) {
        // Mic permission denied or publish failed — connection can still
        // proceed for TTS-only, but voice input will NOT work.
        this.micPublished = false;
        const msg = err instanceof Error ? err.message : "Microphone access denied";
        this.emitError("microphone_permission_denied", msg, false);
      }

      // 5. Set up audio element for remote (agent) audio playback
      this.audioEl = document.createElement("audio");
      this.audioEl.autoplay = true;
      this.audioEl.style.display = "none";
      document.body.appendChild(this.audioEl);

      // 6. Check if the agent worker is already in the room (may have joined
      //    before us if the room was reused)
      this.checkForAgentParticipant();

      this.setState("connected");
      this.reconnectAttempts = 0;
    } catch (err) {
      const message = err instanceof Error ? err.message : "Connection failed";
      this.emitError("websocket_rejected", message, true);
      this.setState("error");
    }
  }

  async disconnect(): Promise<void> {
    this.isIntentionalDisconnect = true;
    this.stopMicrophone();

    if (this.room) {
      await this.room.disconnect();
      this.room = null;
    }

    if (this.audioEl) {
      this.audioEl.srcObject = null;
      this.audioEl.remove();
      this.audioEl = null;
    }

    this.micPublished = false;
    this.agentJoined = false;
    this.setState("disconnected");
  }

  // ─── Microphone ───────────────────────────────────────────────────────
  // LiveKit is the SINGLE owner of microphone audio. Mute/unmute operates
  // on the actual LiveKit publication, not a separate MediaStream.

  async startMicrophone(): Promise<void> {
    if (!this.room) return;
    try {
      await this.room.localParticipant.setMicrophoneEnabled(true);

      // Verify publication
      const publication = this.room.localParticipant.getTrackPublication(
        Track.Source.Microphone,
      );
      if (!publication?.track) {
        throw new Error("LiveKit microphone was not published");
      }

      this.micPublished = true;
      this.events.onMicrophonePublished?.();
    } catch (err) {
      this.micPublished = false;
      const msg = err instanceof Error ? err.message : "Microphone access denied";
      this.emitError("microphone_permission_denied", msg, false);
    }
  }

  stopMicrophone(): void {
    if (this.room) {
      this.room.localParticipant.setMicrophoneEnabled(false).catch(() => {});
    }
    this.micPublished = false;
  }

  /** Mute/unmute via the actual LiveKit microphone publication. */
  async setMuted(muted: boolean): Promise<void> {
    if (!this.room) return;
    try {
      await this.room.localParticipant.setMicrophoneEnabled(!muted);
      // Update micPublished state — if we just unmuted, verify the track exists
      if (!muted) {
        const pub = this.room.localParticipant.getTrackPublication(Track.Source.Microphone);
        this.micPublished = !!pub?.track;
        if (this.micPublished) this.events.onMicrophonePublished?.();
      }
    } catch {
      // non-fatal
    }
  }

  // ─── Vision (send camera frame to agent via data channel) ─────────────

  async sendVisionFrame(jpegBlob: Blob): Promise<void> {
    if (!this.room) return;
    try {
      const buf = await jpegBlob.arrayBuffer();
      const encoded = new Uint8Array(buf);
      // Send as binary data with a topic prefix so the agent can distinguish
      // vision frames from JSON events
      await this.room.localParticipant.publishData(encoded, {
        reliable: false, // vision frames are lossy — don't block on retransmit
        topic: "litt.vision.frame",
      });
    } catch {
      // non-fatal — frame drops are acceptable
    }
  }

  // ─── Barge-in / interruption ──────────────────────────────────────────

  async interrupt(): Promise<void> {
    if (!this.room) return;
    // Send an interrupt signal to the agent worker
    const payload = new TextEncoder().encode(JSON.stringify({ type: "agent.interrupt" }));
    try {
      await this.room.localParticipant.publishData(payload, {
        reliable: true,
        topic: "litt.control",
      });
    } catch {}
  }

  // ─── Internal ─────────────────────────────────────────────────────────

  private setupRoomEvents(): void {
    if (!this.room) return;

    // Remote audio track (agent speaking)
    // Use a loose event handler to avoid generic RemoteTrack<Kind> overload issues
    const roomAny = this.room as unknown as {
      on: (event: string, handler: (...args: unknown[]) => void) => void;
    };
    roomAny.on(RoomEvent.TrackSubscribed, (...args: unknown[]) => {
      const track = args[0] as RemoteTrack;
      if (track && track.kind === Track.Kind.Audio) {
        // attach() returns an HTMLMediaElement with the track already attached
        const mediaEl = (track as { attach: () => HTMLMediaElement }).attach();
        if (this.audioEl) {
          // Use the attached element's srcObject directly
          this.audioEl.srcObject = (mediaEl as HTMLMediaElement).srcObject;
        }
      }
    });

    roomAny.on(RoomEvent.TrackUnsubscribed, (...args: unknown[]) => {
      const track = args[0] as RemoteTrack;
      if (track) {
        (track as { detach: () => void }).detach();
      }
    });

    // Data channel messages (transcripts, state, tool calls)
    this.room.on(RoomEvent.DataReceived, (payload: Uint8Array, participant?: RemoteParticipant, kind?: DataPacket_Kind, topic?: string) => {
      if (topic === "litt.vision.frame" || topic === "litt.control") return; // not for us
      this.handleDataMessage(payload);
    });

    // Connection quality
    this.room.on(RoomEvent.ConnectionQualityChanged, (quality: ConnectionQuality, participant: Participant) => {
      if (participant instanceof RemoteParticipant) {
        this.events.onConnectionQualityChange?.(quality);
      }
    });

    // Reconnection
    this.room.on(RoomEvent.Reconnecting, () => {
      this.setState("reconnecting");
    });

    this.room.on(RoomEvent.Reconnected, () => {
      this.setState("connected");
      this.reconnectAttempts = 0;
    });

    this.room.on(RoomEvent.Disconnected, () => {
      if (!this.isIntentionalDisconnect) {
        // Unexpected disconnect — try to surface the error
        this.emitError("network_interrupted", "Connection to LiTT was lost.", true);
      }
      this.setState("disconnected");
    });

    // Participant connected (the agent worker joining)
    this.room.on(RoomEvent.ParticipantConnected, (participant: RemoteParticipant) => {
      if (participant.kind === ParticipantKind.AGENT) {
        this.agentJoined = true;
        this.events.onAgentJoined?.();
      }
    });

    // Participant disconnected — agent may have left
    this.room.on(RoomEvent.ParticipantDisconnected, (participant: RemoteParticipant) => {
      if (participant.kind === ParticipantKind.AGENT) {
        this.agentJoined = false;
      }
    });
  }

  /** Check if an agent participant is already in the room (e.g. room reuse). */
  private checkForAgentParticipant(): void {
    if (!this.room) return;
    for (const participant of this.room.remoteParticipants.values()) {
      if (participant.kind === ParticipantKind.AGENT) {
        this.agentJoined = true;
        this.events.onAgentJoined?.();
        return;
      }
    }
  }

  private handleDataMessage(payload: Uint8Array): void {
    let text: string;
    try {
      text = new TextDecoder().decode(payload);
    } catch {
      return;
    }

    let event: Record<string, unknown>;
    try {
      event = JSON.parse(text);
    } catch {
      return;
    }

    const type = event.type as string;
    switch (type) {
      case "user_transcript.delta":
        this.events.onUserTranscriptDelta?.((event.text as string) || "");
        break;
      case "user_transcript.completed":
        this.events.onUserTranscriptComplete?.((event.text as string) || "");
        break;
      case "assistant_transcript.delta":
        this.events.onAssistantTranscriptDelta?.((event.text as string) || "");
        break;
      case "assistant_transcript.completed":
        this.events.onAssistantTranscriptComplete?.((event.text as string) || "");
        break;
      case "agent.thinking":
        this.setAgentState("thinking");
        break;
      case "agent.speaking":
        this.setAgentState("speaking");
        break;
      case "agent.idle":
        this.setAgentState("idle");
        break;
      case "tool.call":
        this.events.onToolCall?.({
          name: (event.name as string) || "",
          args: (event.args as Record<string, unknown>) || {},
          callId: (event.callId as string) || "",
        });
        break;
      case "tool.result":
        this.events.onToolResult?.({
          name: (event.name as string) || "",
          callId: (event.callId as string) || "",
          result: event.result,
        });
        break;
      case "error":
        this.events.onError?.({
          code: (event.code as string) || "unknown",
          message: (event.message as string) || "Agent error",
          retryable: (event.retryable as boolean) ?? true,
        });
        break;
    }
  }

  private setState(state: TransportState): void {
    this.state = state;
    this.events.onStateChange?.(state);
  }

  private setAgentState(state: AgentState): void {
    this.agentState = state;
    this.events.onAgentStateChange?.(state);
  }

  private emitError(code: string, message: string, retryable: boolean): void {
    this.events.onError?.({ code, message, retryable });
  }
}
