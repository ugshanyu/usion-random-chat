"use client";

import { useEffect, useRef, useState } from "react";

type ChatState =
  | "idle"
  | "gender_select"
  | "searching"
  | "connected"
  | "partner_left"
  | "location_denied"
  | "connection_error";
type Gender = "male" | "female";

type PartnerInfo = {
  name: string;
  identity: string;
  gender?: string;
  hasUsionId?: boolean;
  distanceKm?: number | null;
};

type Coords = { lat: number; lng: number };

type MutualMatch = {
  myUsionId: string;
  partnerUsionId: string;
};

// Fallback only — the server sends the real ICE config (incl. TURN) after auth.
const ICE_SERVERS_FALLBACK: RTCIceServer[] = [
  { urls: "stun:stun.l.google.com:19302" },
  { urls: "stun:stun1.l.google.com:19302" },
];

// Price for the "Please go back" reconnect action, in MNT. Tweak here to re-price.
// Payment is held in escrow when requested and only settled once the server confirms
// the previous partner was successfully re-paired; failed/cancelled reconnects are
// refunded by sending a SAVE_RESULT with status:"failed" and the receipt token.
const GO_BACK_PRICE_MNT = 500;

function getWsUrl(): string {
  if (typeof window === "undefined") return "";
  const envUrl = process.env.NEXT_PUBLIC_WS_URL;
  if (envUrl) return envUrl;
  const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
  return `${proto}//${window.location.host}`;
}

export default function RandomChatPage() {
  const [state, setState] = useState<ChatState>("idle");
  const [gender, setGender] = useState<Gender | null>(null);
  const [partner, setPartner] = useState<PartnerInfo | null>(null);
  const [searchTime, setSearchTime] = useState(0);
  const [hasLiked, setHasLiked] = useState(false);
  const [partnerLiked, setPartnerLiked] = useState(false);
  const [mutualMatch, setMutualMatch] = useState<MutualMatch | null>(null);
  const [showWaveReceived, setShowWaveReceived] = useState(false);
  const [radiusKm, setRadiusKm] = useState(10);
  // Lifecycle of a paid reconnect:
  //   idle           → user can press the button
  //   pending        → click handled, awaiting PAYMENT_SUCCESS + server reply
  //   reserved       → server is holding the previous partner's next slot
  //   (back to idle on cancel/refund/failure or transitions to `connected` on match)
  const [goBackPending, setGoBackPending] = useState(false);
  const [goBackReserved, setGoBackReserved] = useState(false);
  const [goBackError, setGoBackError] = useState<string | null>(null);
  const [connectionError, setConnectionError] = useState<string | null>(null);

  const usionUserIdRef = useRef<string | null>(null);
  const authTokenRef = useRef<string | null>(null);
  const iceServersRef = useRef<RTCIceServer[]>([]);
  // Auth handshake bookkeeping (reset per WebSocket connection).
  const wsOpenRef = useRef(false);
  const authSentRef = useRef(false);
  const authedRef = useRef(false);
  const wantJoinRef = useRef(false);
  const genderRef = useRef<Gender | null>(null);
  const radiusRef = useRef<number>(10);
  const locationRef = useRef<Coords | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const pcRef = useRef<RTCPeerConnection | null>(null);
  const localStreamRef = useRef<MediaStream | null>(null);
  const localVideoRef = useRef<HTMLVideoElement>(null);
  const remoteVideoRef = useRef<HTMLVideoElement>(null);
  const searchTimerRef = useRef<NodeJS.Timeout | null>(null);
  const connectionTimerRef = useRef<NodeJS.Timeout | null>(null);
  const mountedRef = useRef(true);
  const roleRef = useRef<"caller" | "callee" | null>(null);
  const iceCandidateBuffer = useRef<RTCIceCandidateInit[]>([]);
  const requestIdCounter = useRef(0);
  const pendingRequestRef = useRef<Record<number, (data: any) => void>>({});
  const partnerUsionIdRef = useRef<string | null>(null);
  const goBackReceiptRef = useRef<string | null>(null);

  // ─── Init: generate ID + listen for Usion INIT ──────────────────

  useEffect(() => {
    mountedRef.current = true;

    // Listen for messages from parent (web iframe sends object, mobile WebView sends JSON string)
    const handleParentMessage = (event: MessageEvent) => {
      let d = event.data;
      if (typeof d === "string") {
        try { d = JSON.parse(d); } catch { return; }
      }
      if (!d || typeof d !== "object") return;

      if (d.type === "INIT" && d.config) {
        // Identity is proven to the matchmaking server via this scoped token —
        // we never send a self-asserted user id. Host re-mints it before expiry.
        if (d.config.authToken) authTokenRef.current = d.config.authToken;
        if (d.config.userId) usionUserIdRef.current = d.config.userId;
        maybeSendAuth();
      }
      // Handle SEND_MESSAGE response
      if (d._requestId && pendingRequestRef.current[d._requestId]) {
        pendingRequestRef.current[d._requestId](d);
        delete pendingRequestRef.current[d._requestId];
      }
    };
    window.addEventListener("message", handleParentMessage);

    // Tell parent we're ready so it sends INIT with userId
    console.log("[READY] Sending READY to parent");
    const rn = (window as any).ReactNativeWebView;
    if (rn) {
      rn.postMessage(JSON.stringify({ type: "READY" }));
    } else if (window.parent !== window) {
      window.parent.postMessage({ type: "READY" }, "*");
    }

    return () => {
      mountedRef.current = false;
      window.removeEventListener("message", handleParentMessage);
      cleanup();
    };
  }, []);

  // ─── Search Timer ───────────────────────────────────────────────

  useEffect(() => {
    if (state === "searching") {
      setSearchTime(0);
      searchTimerRef.current = setInterval(() => {
        setSearchTime((t) => t + 1);
      }, 1000);
    } else {
      if (searchTimerRef.current) {
        clearInterval(searchTimerRef.current);
        searchTimerRef.current = null;
      }
    }
    return () => {
      if (searchTimerRef.current) clearInterval(searchTimerRef.current);
    };
  }, [state]);

  // ─── Helpers ────────────────────────────────────────────────────

  /** Send postMessage to parent — works in both web iframe and React Native WebView */
  function postToParent(payload: Record<string, any>) {
    const rn = (window as any).ReactNativeWebView;
    if (rn) {
      // Mobile WebView
      console.log("[postToParent] Using ReactNativeWebView.postMessage");
      rn.postMessage(JSON.stringify(payload));
    } else if (window.parent !== window) {
      // Web iframe
      console.log("[postToParent] Using window.parent.postMessage");
      window.parent.postMessage(payload, "*");
    } else {
      console.log("[postToParent] Not in iframe or WebView — skipping");
    }
  }

  /** Check if we're embedded in a parent (iframe or WebView) */
  function isEmbedded(): boolean {
    return !!(window as any).ReactNativeWebView || window.parent !== window;
  }

  /**
   * Ask the parent to charge the user. Mirrors the Usion SDK protocol exactly so
   * the existing PaymentModal + escrow machinery in the parent works unchanged.
   * Resolves with { receiptToken, newBalance, transactionId } on approval,
   * rejects with Error(reason) on PAYMENT_FAILED, cancellation, or 60s timeout.
   */
  function requestPayment(amount: number, reason: string): Promise<{
    receiptToken: string | null;
    newBalance?: number;
    transactionId?: string;
  }> {
    return new Promise((resolve, reject) => {
      if (!isEmbedded()) {
        // Standalone dev — no parent to charge. Resolve with a null receipt
        // so the action can still be tested without a wallet in the loop.
        resolve({ receiptToken: null });
        return;
      }

      const requestId = ++requestIdCounter.current;
      const TIMEOUT_MS = 60_000;

      const handler = (event: MessageEvent) => {
        let d: any = event.data;
        if (typeof d === "string") {
          try { d = JSON.parse(d); } catch { return; }
        }
        if (!d || d._requestId !== requestId) return;

        if (d.type === "PAYMENT_SUCCESS") {
          cleanup();
          resolve({
            receiptToken: d.receiptToken || null,
            newBalance: d.newBalance,
            transactionId: d.transactionId,
          });
        } else if (d.type === "PAYMENT_FAILED") {
          cleanup();
          reject(new Error(d.reason || "Payment failed"));
        }
      };

      const timer = setTimeout(() => {
        cleanup();
        reject(new Error("Payment confirmation timeout"));
      }, TIMEOUT_MS);

      const cleanup = () => {
        clearTimeout(timer);
        window.removeEventListener("message", handler);
      };

      window.addEventListener("message", handler);
      postToParent({
        type: "PAYMENT_REQUEST",
        _requestId: requestId,
        amount,
        reason,
      });
    });
  }

  /**
   * Ask the parent to settle (or refund) an escrowed payment using the receipt token.
   * Mirrors the video editor pattern (useVideoGeneration.saveSuccessResult / saveFailureResult).
   */
  function settleGoBackReceipt(success: boolean, error?: string) {
    const receiptToken = goBackReceiptRef.current;
    if (!receiptToken || !isEmbedded()) return;
    goBackReceiptRef.current = null;

    const metadata: Record<string, any> = {
      type: "action",
      action: "go_back",
      notify: false,
      receipt_token: receiptToken,
    };
    if (!success) {
      metadata.status = "failed";
      metadata.error = error || "reconnect_failed";
    }
    postToParent({
      type: "SAVE_RESULT",
      data: success ? "go_back_reconnect_ok" : "",
      metadata,
    });
  }

  function wsSend(type: string, data: Record<string, any> = {}) {
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type, ...data }));
    }
  }

  /**
   * Send the auth frame once both the socket is open AND we have the iframe
   * token from the parent's INIT. Either can arrive first, so this is called
   * from both the INIT handler and ws.onopen.
   */
  function maybeSendAuth() {
    if (authSentRef.current) return;
    if (!wsOpenRef.current || !authTokenRef.current) return;
    authSentRef.current = true;
    wsSend("auth", { token: authTokenRef.current });
  }

  function closePeerConnection() {
    if (connectionTimerRef.current) {
      clearTimeout(connectionTimerRef.current);
      connectionTimerRef.current = null;
    }
    if (pcRef.current) {
      pcRef.current.close();
      pcRef.current = null;
    }
    roleRef.current = null;
    iceCandidateBuffer.current = [];
    if (remoteVideoRef.current) remoteVideoRef.current.srcObject = null;
  }

  function stopLocalStream() {
    if (localStreamRef.current) {
      localStreamRef.current.getTracks().forEach((t) => t.stop());
      localStreamRef.current = null;
    }
    if (localVideoRef.current) localVideoRef.current.srcObject = null;
  }

  function cleanup() {
    closePeerConnection();
    stopLocalStream();
    if (wsRef.current) {
      const ws = wsRef.current as WebSocket & { intentionalClose?: boolean };
      wsRef.current = null;
      ws.intentionalClose = true;
      ws.close();
    }
    wsOpenRef.current = false;
    authedRef.current = false;
  }

  function failConnection(message: string) {
    if (!mountedRef.current) return;
    setConnectionError(message);
    wsSend("leave");
    cleanup();
    setPartner(null);
    resetLikeState();
    setState("connection_error");
  }

  function resetLikeState() {
    setHasLiked(false);
    setPartnerLiked(false);
    setMutualMatch(null);
    setShowWaveReceived(false);
    partnerUsionIdRef.current = null;
  }

  async function ensureLocation(): Promise<Coords | null> {
    if (locationRef.current) return locationRef.current;
    if (typeof navigator === "undefined" || !("geolocation" in navigator)) {
      return null;
    }
    return new Promise((resolve) => {
      navigator.geolocation.getCurrentPosition(
        (pos) => {
          const coords: Coords = {
            lat: pos.coords.latitude,
            lng: pos.coords.longitude,
          };
          locationRef.current = coords;
          resolve(coords);
        },
        (err) => {
          console.log("[Location] denied/failed:", err.message);
          resolve(null);
        },
        { enableHighAccuracy: false, timeout: 10000, maximumAge: 5 * 60 * 1000 }
      );
    });
  }

  // Preferences only — identity is established by the auth handshake, not here.
  function buildJoinPayload() {
    return {
      gender: genderRef.current,
      lat: locationRef.current?.lat,
      lng: locationRef.current?.lng,
      radiusKm: radiusRef.current,
    };
  }

  async function getLocalStream(): Promise<MediaStream> {
    if (localStreamRef.current) return localStreamRef.current;
    const stream = await navigator.mediaDevices.getUserMedia({
      video: { width: 640, height: 480, frameRate: 24 },
      audio: true,
    });
    localStreamRef.current = stream;
    if (localVideoRef.current) {
      localVideoRef.current.srcObject = stream;
    }
    return stream;
  }

  function createPeerConnection(): RTCPeerConnection {
    closePeerConnection();
    const iceServers = iceServersRef.current.length ? iceServersRef.current : ICE_SERVERS_FALLBACK;
    const pc = new RTCPeerConnection({ iceServers });
    pcRef.current = pc;
    connectionTimerRef.current = setTimeout(() => {
      if (pcRef.current === pc && pc.connectionState !== "connected") {
        failConnection("Video could not connect. Check your network and try again.");
      }
    }, 20_000);

    pc.onicecandidate = (event) => {
      if (event.candidate) {
        wsSend("ice_candidate", { payload: event.candidate.toJSON() });
      }
    };

    pc.ontrack = (event) => {
      if (remoteVideoRef.current && event.streams[0]) {
        remoteVideoRef.current.srcObject = event.streams[0];
      }
    };

    pc.onconnectionstatechange = () => {
      if (pc.connectionState === "connected" && mountedRef.current) {
        if (connectionTimerRef.current) {
          clearTimeout(connectionTimerRef.current);
          connectionTimerRef.current = null;
        }
        setState("connected");
      } else if (pc.connectionState === "failed") {
        failConnection("Video could not connect. Check your network and try again.");
      }
    };

    return pc;
  }

  async function handleOffer(offer: RTCSessionDescriptionInit) {
    const pc = createPeerConnection();
    const stream = await getLocalStream();
    stream.getTracks().forEach((track) => pc.addTrack(track, stream));

    await pc.setRemoteDescription(new RTCSessionDescription(offer));
    for (const candidate of iceCandidateBuffer.current) {
      await pc.addIceCandidate(new RTCIceCandidate(candidate));
    }
    iceCandidateBuffer.current = [];

    const answer = await pc.createAnswer();
    await pc.setLocalDescription(answer);
    wsSend("answer", { payload: answer });
  }

  async function handleAnswer(answer: RTCSessionDescriptionInit) {
    const pc = pcRef.current;
    if (!pc) return;
    await pc.setRemoteDescription(new RTCSessionDescription(answer));
    for (const candidate of iceCandidateBuffer.current) {
      await pc.addIceCandidate(new RTCIceCandidate(candidate));
    }
    iceCandidateBuffer.current = [];
  }

  async function handleIceCandidate(candidate: RTCIceCandidateInit) {
    const pc = pcRef.current;
    if (pc && pc.remoteDescription) {
      await pc.addIceCandidate(new RTCIceCandidate(candidate));
    } else {
      iceCandidateBuffer.current.push(candidate);
    }
  }

  function connectWebSocket() {
    // Reset per-connection auth bookkeeping.
    wsOpenRef.current = false;
    authSentRef.current = false;
    authedRef.current = false;
    wantJoinRef.current = true;
    setConnectionError(null);

    const ws = new WebSocket(`${getWsUrl()}/ws`) as WebSocket & { intentionalClose?: boolean };
    ws.intentionalClose = false;
    wsRef.current = ws;

    ws.onopen = () => {
      wsOpenRef.current = true;
      maybeSendAuth(); // identify before doing anything else
    };

    ws.onmessage = async (event) => {
      let data: any;
      try {
        data = JSON.parse(event.data);
      } catch {
        return;
      }

      switch (data.type) {
        case "authed":
          authedRef.current = true;
          // Now that the server trusts our identity, enter the queue.
          if (wantJoinRef.current) {
            wantJoinRef.current = false;
            wsSend("join_queue", buildJoinPayload());
          }
          break;

        case "config":
          if (Array.isArray(data.iceServers)) iceServersRef.current = data.iceServers;
          break;

        case "auth_error":
          console.error("[auth] rejected:", data.reason);
          failConnection(
            data.reason === "invalid_token"
              ? "Your session could not be verified. Close and reopen this app."
              : "The connection timed out. Please try again."
          );
          break;

        case "queued":
          break;

        case "matched":
          setPartner(data.partner);
          resetLikeState();
          setGoBackPending(false);
          setGoBackReserved(false);
          setGoBackError(null);
          // If this `matched` is the response to our paid go_back request,
          // settle escrow now. Only the requester holds a receipt token; the
          // other side sees a free match.
          if (goBackReceiptRef.current) {
            settleGoBackReceipt(true);
          }
          roleRef.current = data.role;

          if (data.role === "caller") {
            try {
              const pc = createPeerConnection();
              try {
                const stream = await getLocalStream();
                stream.getTracks().forEach((track) => pc.addTrack(track, stream));
              } catch {
                failConnection("Camera and microphone access are required for video chat.");
                break;
              }
              const offer = await pc.createOffer();
              await pc.setLocalDescription(offer);
              wsSend("offer", { payload: offer });
            } catch {
              failConnection("Video could not start. Please try again.");
            }
          }
          break;

        case "offer":
          try { await handleOffer(data.payload); }
          catch { failConnection("Camera and microphone access are required for video chat."); }
          break;

        case "answer":
          try { await handleAnswer(data.payload); }
          catch { failConnection("Video could not connect. Please try again."); }
          break;

        case "ice_candidate":
          try { await handleIceCandidate(data.payload); } catch {}
          break;

        case "like_sent":
          break;

        case "partner_liked":
          setPartnerLiked(true);
          break;

        case "mutual_like": {
          console.log("[MutualLike] Received:", JSON.stringify({ myUsionUserId: data.myUsionUserId, partnerUsionUserId: data.partnerUsionUserId }));
          setPartnerLiked(true);
          const partnerId = data.partnerUsionUserId || null;
          partnerUsionIdRef.current = partnerId;
          setMutualMatch({
            myUsionId: data.myUsionUserId,
            partnerUsionId: data.partnerUsionUserId,
          });
          // Auto-dismiss match animation after 2s
          setTimeout(() => setMutualMatch(null), 2000);

          // Immediately request to send 👋 message
          if (partnerId && isEmbedded()) {
            console.log("[MutualLike] Sending CREATE_PERSONAL_CHAT + SEND_MESSAGE_REQUEST for:", partnerId);
            postToParent({
              type: "CREATE_PERSONAL_CHAT",
              peerUserId: partnerId,
            });

            const reqId = ++requestIdCounter.current;
            pendingRequestRef.current[reqId] = (response: any) => {
              console.log("[MutualLike] Send message response:", JSON.stringify(response));
              if (response.success) {
                wsSend("wave");
              }
            };
            postToParent({
              type: "SEND_MESSAGE_REQUEST",
              _requestId: reqId,
              recipientId: partnerId,
              message: "👋",
            });
          }
          break;
        }

        case "wave_received":
          setShowWaveReceived(true);
          setTimeout(() => setShowWaveReceived(false), 2000);
          break;

        case "wave_sent":
          break;

        case "partner_left":
          closePeerConnection();
          setPartner(null);
          resetLikeState();
          if (mountedRef.current) setState("partner_left");
          break;

        case "go_back_reserved":
          // Server is holding the previous partner's next slot for us.
          setGoBackPending(false);
          setGoBackReserved(true);
          setGoBackError(null);
          break;

        case "go_back_cancelled":
          // Server confirms our cancel. UI state was already cleared in
          // handleCancelGoBack; this is just an ack.
          break;

        case "go_back_failed": {
          const reasonMap: Record<string, string> = {
            no_previous: "No previous match to bring back",
            offline: "They're no longer online",
            already_reserved: "Someone else is already waiting for them",
          };
          setGoBackPending(false);
          setGoBackReserved(false);
          setGoBackError(reasonMap[data.reason] || "Couldn't reconnect");
          // Refund: the reconnect never happened, so release the escrow.
          settleGoBackReceipt(false, data.reason || "reconnect_failed");
          break;
        }
      }
    };

    ws.onclose = () => {
      if (wsRef.current === ws) wsRef.current = null;
      wsOpenRef.current = false;
      authedRef.current = false;
      if (!ws.intentionalClose && mountedRef.current) {
        failConnection("The connection was interrupted. Please try again.");
      }
    };

    ws.onerror = () => {};
  }

  // ─── Actions ────────────────────────────────────────────────────

  function handleStartTap() {
    setState("gender_select");
  }

  async function handleGenderSelect(g: Gender) {
    setGender(g);
    genderRef.current = g;
    const coords = await ensureLocation();
    if (!mountedRef.current) return;
    if (!coords) {
      setState("location_denied");
      return;
    }
    setConnectionError(null);
    setState("searching");
    connectWebSocket();
  }

  function handleRetryConnection() {
    if (!genderRef.current || !locationRef.current) {
      setState("gender_select");
      return;
    }
    setConnectionError(null);
    setState("searching");
    connectWebSocket();
  }

  async function handleRetryLocation() {
    locationRef.current = null;
    const coords = await ensureLocation();
    if (!mountedRef.current) return;
    if (!coords) {
      // stay on location_denied
      return;
    }
    setState("searching");
    connectWebSocket();
  }

  /**
   * If a paid reconnect is currently held in escrow, refund it and tell the
   * server to drop the reservation. Used by every action that means "I'm
   * giving up on the reservation": Find Next, Exit, manual cancel.
   */
  function abortReservationIfActive() {
    if (!goBackReserved && !goBackPending) return;
    if (goBackReceiptRef.current) {
      settleGoBackReceipt(false, "user_cancelled");
    }
    if (goBackReserved && wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
      wsSend("cancel_go_back");
    }
    setGoBackReserved(false);
    setGoBackPending(false);
  }

  function handleNext() {
    abortReservationIfActive();
    closePeerConnection();
    setPartner(null);
    resetLikeState();
    setGoBackError(null);
    setState("searching");
    wsSend("next", buildJoinPayload());
  }

  function handleEnd() {
    abortReservationIfActive();
    wsSend("leave");
    cleanup();
    setPartner(null);
    resetLikeState();
    setState("idle");
  }

  function handleFindNext() {
    abortReservationIfActive();
    closePeerConnection();
    setPartner(null);
    resetLikeState();
    setGoBackError(null);
    setState("searching");

    if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN && authedRef.current) {
      wsSend("join_queue", buildJoinPayload());
    } else {
      connectWebSocket();
    }
  }

  async function handleGoBack() {
    if (goBackPending || goBackReserved) return;
    // Needs an active WS so the server can look up ws._info for both sides. In partner_left
    // state the socket is still open, so this is safe.
    if (!wsRef.current || wsRef.current.readyState !== WebSocket.OPEN) {
      setGoBackError("Not connected");
      return;
    }

    setGoBackPending(true);
    setGoBackError(null);

    // 1) Ask the parent to charge the user. This puts funds in escrow and returns
    //    a receipt token we'll settle once the server confirms the reconnect.
    let receiptToken: string | null = null;
    try {
      const result = await requestPayment(
        GO_BACK_PRICE_MNT,
        `Reconnect with last match · ${GO_BACK_PRICE_MNT}₮`
      );
      receiptToken = result.receiptToken;
    } catch (err: any) {
      // User cancelled the modal, insufficient balance, or timeout — no charge happened.
      if (!mountedRef.current) return;
      setGoBackPending(false);
      setGoBackError(err?.message || "Payment cancelled");
      return;
    }

    if (!mountedRef.current) return;

    // 2) Socket may have dropped during the modal. If so, immediately refund.
    if (!wsRef.current || wsRef.current.readyState !== WebSocket.OPEN) {
      goBackReceiptRef.current = receiptToken;
      settleGoBackReceipt(false, "socket_closed");
      setGoBackPending(false);
      setGoBackError("Not connected");
      return;
    }

    // 3) Send the reconnect request. We'll settle or refund the receipt when the
    //    server replies with `matched` (settle), `go_back_reserved` (hold), or
    //    `go_back_failed` (refund).
    goBackReceiptRef.current = receiptToken;
    wsSend("go_back");
  }

  /**
   * User wants to give up on the reservation (e.g. they don't want to wait
   * any longer). Refund the held escrow and tell the server to drop the slot.
   */
  function handleCancelGoBack() {
    if (!goBackReserved) return;
    settleGoBackReceipt(false, "user_cancelled");
    setGoBackReserved(false);
    setGoBackPending(false);
    setGoBackError(null);
    if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
      wsSend("cancel_go_back");
    }
  }

  function handleLike() {
    if (hasLiked) return;
    setHasLiked(true);
    wsSend("like");
  }

  // Always show like button when connected
  const showLikeButton = state === "connected" && !!partner;

  // ─── Render ─────────────────────────────────────────────────────

  return (
    <div style={styles.container}>
      <style>{`
        @keyframes pulse-like {
          0%, 100% { box-shadow: 0 0 8px rgba(236,72,153,0.3); }
          50% { box-shadow: 0 0 18px rgba(236,72,153,0.6); }
        }
      `}</style>
      <video
        ref={remoteVideoRef}
        autoPlay
        playsInline
        style={{
          ...styles.remoteVideo,
          display: state === "connected" ? "block" : "none",
        }}
      />

      <video
        ref={localVideoRef}
        autoPlay
        playsInline
        muted
        style={{
          ...styles.localVideo,
          display:
            state === "connected" || state === "searching" ? "block" : "none",
        }}
      />

      {state === "connected" && partner && (
        <div style={styles.partnerInfo}>
          <div style={styles.partnerDot} />
          <span style={styles.partnerName}>{partner.name}</span>
          {typeof partner.distanceKm === "number" && (
            <span style={styles.partnerDistance}>· {partner.distanceKm} km away</span>
          )}
        </div>
      )}

      {/* ─── Idle ─── */}
      {state === "idle" && (
        <div style={styles.centerContent}>
          <div style={styles.logo}>
            <svg width="64" height="64" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5">
              <path d="M15.75 6a3.75 3.75 0 1 1-7.5 0 3.75 3.75 0 0 1 7.5 0ZM4.501 20.118a7.5 7.5 0 0 1 14.998 0A17.933 17.933 0 0 1 12 21.75c-2.676 0-5.216-.584-7.499-1.632Z" />
            </svg>
          </div>
          <h1 style={styles.title}>Random Chat</h1>
          <p style={styles.subtitle}>Meet someone new via video chat</p>
          <button onClick={handleStartTap} style={styles.startButton}>
            Start
          </button>
        </div>
      )}

      {/* ─── Gender Selection ─── */}
      {state === "gender_select" && (
        <div style={styles.centerContent}>
          <h2 style={styles.genderTitle}>I am</h2>
          <div style={styles.genderRow}>
            <button onClick={() => handleGenderSelect("male")} style={styles.genderButton}>
              <div style={styles.genderIcon}>
                <svg width="40" height="40" viewBox="0 0 24 24" fill="none" stroke="#60a5fa" strokeWidth="2">
                  <circle cx="10" cy="14" r="5" />
                  <path d="M19 5l-5.4 5.4M19 5h-5M19 5v5" />
                </svg>
              </div>
              <span style={styles.genderLabel}>Male</span>
            </button>
            <button onClick={() => handleGenderSelect("female")} style={styles.genderButton}>
              <div style={styles.genderIcon}>
                <svg width="40" height="40" viewBox="0 0 24 24" fill="none" stroke="#f472b6" strokeWidth="2">
                  <circle cx="12" cy="9" r="5" />
                  <path d="M12 14v7M9 18h6" />
                </svg>
              </div>
              <span style={styles.genderLabel}>Female</span>
            </button>
          </div>

          <div style={styles.radiusWrap}>
            <div style={styles.radiusLabelRow}>
              <span style={styles.radiusLabel}>Search radius</span>
              <span style={styles.radiusValue}>{radiusKm} km</span>
            </div>
            <input
              type="range"
              min={3}
              max={30}
              step={1}
              value={radiusKm}
              onChange={(e) => {
                const v = Number(e.target.value);
                setRadiusKm(v);
                radiusRef.current = v;
              }}
              style={styles.radiusSlider}
              className="radius-slider"
            />
            <div style={styles.radiusTicks}>
              <span>3 km</span>
              <span>30 km</span>
            </div>
          </div>

          <button onClick={() => setState("idle")} style={styles.cancelButton}>
            Back
          </button>
        </div>
      )}

      {/* ─── Location Denied ─── */}
      {state === "location_denied" && (
        <div style={styles.centerContent}>
          <div style={styles.logo}>
            <svg width="48" height="48" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5">
              <path d="M12 22s-8-7.5-8-13a8 8 0 1116 0c0 5.5-8 13-8 13z" />
              <circle cx="12" cy="9" r="2.5" />
            </svg>
          </div>
          <h2 style={styles.title}>Location required</h2>
          <p style={styles.subtitle}>We need your location to match you with people nearby.</p>
          <div style={styles.leftButtons}>
            <button onClick={handleRetryLocation} style={styles.startButton}>
              Allow location
            </button>
            <button onClick={() => setState("idle")} style={styles.cancelButton}>
              Back
            </button>
          </div>
        </div>
      )}

      {/* ─── Connection Error ─── */}
      {state === "connection_error" && (
        <div style={styles.centerContent}>
          <div style={styles.logo}>
            <svg width="48" height="48" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5">
              <path d="M12 9v4M12 17h.01" />
              <path d="M10.3 3.5 2.7 17a2 2 0 0 0 1.7 3h15.2a2 2 0 0 0 1.7-3L13.7 3.5a2 2 0 0 0-3.4 0Z" />
            </svg>
          </div>
          <h2 style={styles.title}>Connection problem</h2>
          <p style={styles.subtitle}>{connectionError || "Could not connect. Please try again."}</p>
          <div style={styles.leftButtons}>
            <button onClick={handleRetryConnection} style={styles.startButton}>
              Try again
            </button>
            <button onClick={() => setState("idle")} style={styles.cancelButton}>
              Back
            </button>
          </div>
        </div>
      )}

      {/* ─── Searching ─── */}
      {state === "searching" && (
        <div style={styles.centerContent}>
          <div style={styles.pulseContainer}>
            <div style={styles.pulseRing} />
            <div style={styles.pulseCore}>
              <svg width="32" height="32" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                <path d="M21 21l-5.197-5.197m0 0A7.5 7.5 0 105.196 5.196a7.5 7.5 0 0010.607 10.607z" />
              </svg>
            </div>
          </div>
          <p style={styles.searchText}>Looking for someone...</p>
          <p style={styles.searchTimer}>{searchTime}s</p>
          <button onClick={handleEnd} style={styles.cancelButton}>
            Cancel
          </button>
        </div>
      )}

      {/* ─── Partner Left ─── */}
      {state === "partner_left" && (
        <div style={styles.centerContent}>
          <p style={styles.leftText}>They disconnected</p>

          {goBackReserved ? (
            <>
              <div style={styles.goBackWaiting}>
                <div style={styles.goBackSpinner} />
                <span>Waiting for them to be free…</span>
              </div>
              <button onClick={handleCancelGoBack} style={styles.goBackCancelLink}>
                Cancel & refund
              </button>
            </>
          ) : (
            <button
              onClick={handleGoBack}
              disabled={goBackPending}
              style={styles.goBackButton}
              title={`Reserve their next slot — ${GO_BACK_PRICE_MNT}₮`}
            >
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                <path d="M3 12a9 9 0 1 0 3-6.7" />
                <path d="M3 4v5h5" />
              </svg>
              <span>
                {goBackPending
                  ? "Bringing them back..."
                  : `Please go back · ${GO_BACK_PRICE_MNT}₮`}
              </span>
            </button>
          )}

          {goBackError && <p style={styles.goBackError}>{goBackError}</p>}
          <div style={styles.leftButtons}>
            <button onClick={handleFindNext} style={styles.startButton}>
              Find Next
            </button>
            <button onClick={handleEnd} style={styles.cancelButton}>
              Exit
            </button>
          </div>
        </div>
      )}

      {/* ─── Connected Controls ─── */}
      {state === "connected" && (
        <div style={styles.controls}>
          {/* Like button */}
          {showLikeButton && (
            <button
              onClick={handleLike}
              style={{
                ...styles.controlButton,
                ...(hasLiked ? styles.likeActive : {}),
                ...(partnerLiked && !hasLiked ? styles.partnerLikedHighlight : {}),
                position: "relative" as const,
              }}
              title={hasLiked ? "Liked" : partnerLiked ? "They liked you!" : "Like"}
            >
              {partnerLiked && !hasLiked && (
                <span style={styles.partnerLikedBadge}>!</span>
              )}
              <svg
                width="24"
                height="24"
                viewBox="0 0 24 24"
                fill={hasLiked ? "currentColor" : "none"}
                stroke="currentColor"
                strokeWidth="2"
              >
                <path d="M20.84 4.61a5.5 5.5 0 0 0-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 0 0-7.78 7.78l1.06 1.06L12 21.23l7.78-7.78 1.06-1.06a5.5 5.5 0 0 0 0-7.78z" />
              </svg>
              <span style={styles.controlLabel}>
                {hasLiked ? "Liked" : partnerLiked ? "Likes you!" : "Like"}
              </span>
            </button>
          )}

          {/* End button */}
          <button onClick={handleEnd} style={styles.controlButton} title="End chat">
            <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
              <path d="M18 6L6 18M6 6l12 12" />
            </svg>
            <span style={styles.controlLabel}>End</span>
          </button>

          {/* Next button (rightmost, red) */}
          <button onClick={handleNext} style={styles.endButton} title="Next person">
            <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
              <path d="M3 8L7 12L3 16" /><path d="M10 8L14 12L10 16" /><path d="M17 8L21 12L17 16" />
            </svg>
            <span style={styles.controlLabel}>Next</span>
          </button>
        </div>
      )}

      {/* ─── Wave Received Animation ─── */}
      {showWaveReceived && (
        <div style={styles.waveOverlay}>
          <div style={styles.waveEmoji}>👋</div>
        </div>
      )}

      {/* ─── Mutual Match Animation (auto-dismiss) ─── */}
      {mutualMatch && (
        <div style={styles.matchAnimOverlay}>
          <div style={styles.matchAnimContent}>
            <svg width="64" height="64" viewBox="0 0 24 24" fill="#ec4899" stroke="none">
              <path d="M20.84 4.61a5.5 5.5 0 0 0-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 0 0-7.78 7.78l1.06 1.06L12 21.23l7.78-7.78 1.06-1.06a5.5 5.5 0 0 0 0-7.78z" />
            </svg>
            <h2 style={styles.matchTitle}>It&#39;s a Match!</h2>
          </div>
        </div>
      )}

      <style>{`
        @keyframes pulse-ring {
          0% { transform: scale(1); opacity: 0.4; }
          50% { transform: scale(1.5); opacity: 0; }
          100% { transform: scale(1); opacity: 0.4; }
        }
        @keyframes match-pop {
          0% { transform: scale(0.5); opacity: 0; }
          60% { transform: scale(1.1); }
          100% { transform: scale(1); opacity: 1; }
        }
        @keyframes match-fade {
          0% { opacity: 1; }
          70% { opacity: 1; }
          100% { opacity: 0; }
        }
        @keyframes wave-float {
          0% { transform: scale(0.3) translateY(40px); opacity: 0; }
          20% { transform: scale(1.2) translateY(0); opacity: 1; }
          40% { transform: scale(1) rotate(-15deg); }
          60% { transform: scale(1) rotate(15deg); }
          80% { transform: scale(1) rotate(-10deg); opacity: 1; }
          100% { transform: scale(0.8) translateY(-60px); opacity: 0; }
        }
        button:hover { opacity: 0.85 !important; }
        button:active { transform: scale(0.95); }
        @keyframes spin {
          to { transform: rotate(360deg); }
        }
        .radius-slider::-webkit-slider-thumb {
          -webkit-appearance: none;
          appearance: none;
          width: 20px;
          height: 20px;
          border-radius: 50%;
          background: #fff;
          cursor: pointer;
          border: none;
          box-shadow: 0 1px 4px rgba(0,0,0,0.35);
        }
        .radius-slider::-moz-range-thumb {
          width: 20px;
          height: 20px;
          border-radius: 50%;
          background: #fff;
          cursor: pointer;
          border: none;
          box-shadow: 0 1px 4px rgba(0,0,0,0.35);
        }
      `}</style>
    </div>
  );
}

// ─── Styles ───────────────────────────────────────────────────────

const styles: Record<string, React.CSSProperties> = {
  container: {
    position: "relative",
    width: "100%",
    height: "100dvh",
    background: "#000",
    overflow: "hidden",
    color: "#fff",
  },
  remoteVideo: {
    position: "absolute",
    inset: 0,
    width: "100%",
    height: "100%",
    objectFit: "cover",
  },
  localVideo: {
    position: "absolute",
    top: 16,
    right: 16,
    width: 140,
    height: 105,
    objectFit: "cover",
    borderRadius: 12,
    border: "2px solid rgba(255,255,255,0.2)",
    zIndex: 10,
    transform: "scaleX(-1)",
    background: "#111",
  },
  partnerInfo: {
    position: "absolute",
    top: 16,
    left: 16,
    display: "flex",
    alignItems: "center",
    gap: 8,
    padding: "8px 14px",
    background: "rgba(0,0,0,0.6)",
    borderRadius: 24,
    backdropFilter: "blur(8px)",
    zIndex: 10,
  },
  partnerDot: {
    width: 8,
    height: 8,
    borderRadius: "50%",
    background: "#22c55e",
  },
  partnerName: {
    fontSize: 14,
    fontWeight: 500,
    color: "#fff",
  },
  partnerDistance: {
    fontSize: 13,
    fontWeight: 400,
    color: "rgba(255,255,255,0.6)",
  },
  centerContent: {
    position: "absolute",
    inset: 0,
    display: "flex",
    flexDirection: "column",
    alignItems: "center",
    justifyContent: "center",
    gap: 16,
    zIndex: 5,
  },
  logo: {
    width: 80,
    height: 80,
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    borderRadius: "50%",
    background: "rgba(255,255,255,0.08)",
    marginBottom: 8,
  },
  title: { fontSize: 28, fontWeight: 700, margin: 0, letterSpacing: "-0.02em" },
  subtitle: { fontSize: 15, color: "rgba(255,255,255,0.5)", margin: 0 },
  // Gender
  genderTitle: { fontSize: 22, fontWeight: 600, margin: 0, marginBottom: 8 },
  genderRow: { display: "flex", gap: 20 },
  genderButton: {
    display: "flex",
    flexDirection: "column",
    alignItems: "center",
    gap: 10,
    padding: "24px 32px",
    background: "rgba(255,255,255,0.06)",
    border: "1px solid rgba(255,255,255,0.12)",
    borderRadius: 16,
    color: "#fff",
    cursor: "pointer",
    transition: "all 0.15s",
    minWidth: 120,
  },
  genderIcon: {
    width: 56, height: 56,
    display: "flex", alignItems: "center", justifyContent: "center",
    borderRadius: "50%",
    background: "rgba(255,255,255,0.06)",
  },
  genderLabel: { fontSize: 15, fontWeight: 500 },
  // Radius slider
  radiusWrap: {
    display: "flex",
    flexDirection: "column",
    width: 280,
    marginTop: 24,
    gap: 8,
  },
  radiusLabelRow: {
    display: "flex",
    justifyContent: "space-between",
    alignItems: "baseline",
  },
  radiusLabel: {
    fontSize: 13,
    color: "rgba(255,255,255,0.6)",
    fontWeight: 500,
  },
  radiusValue: {
    fontSize: 16,
    color: "#fff",
    fontWeight: 600,
    fontVariantNumeric: "tabular-nums",
  },
  radiusSlider: {
    width: "100%",
    appearance: "none",
    WebkitAppearance: "none",
    height: 4,
    borderRadius: 2,
    background: "rgba(255,255,255,0.18)",
    outline: "none",
    cursor: "pointer",
  },
  radiusTicks: {
    display: "flex",
    justifyContent: "space-between",
    fontSize: 11,
    color: "rgba(255,255,255,0.4)",
  },
  // Buttons
  startButton: {
    marginTop: 16, padding: "14px 48px", fontSize: 16, fontWeight: 600,
    color: "#000", background: "#fff", border: "none", borderRadius: 12,
    cursor: "pointer", transition: "all 0.15s",
  },
  cancelButton: {
    marginTop: 8, padding: "10px 32px", fontSize: 14, fontWeight: 500,
    color: "rgba(255,255,255,0.7)", background: "rgba(255,255,255,0.1)",
    border: "none", borderRadius: 10, cursor: "pointer", transition: "all 0.15s",
  },
  pulseContainer: {
    position: "relative", width: 80, height: 80,
    display: "flex", alignItems: "center", justifyContent: "center",
  },
  pulseRing: {
    position: "absolute", inset: 0, borderRadius: "50%",
    border: "2px solid rgba(255,255,255,0.3)",
    animation: "pulse-ring 2s ease-in-out infinite",
  },
  pulseCore: {
    display: "flex", alignItems: "center", justifyContent: "center",
    width: 56, height: 56, borderRadius: "50%",
    background: "rgba(255,255,255,0.1)",
  },
  searchText: { fontSize: 16, color: "rgba(255,255,255,0.7)", margin: 0 },
  searchTimer: {
    fontSize: 13, color: "rgba(255,255,255,0.35)", margin: 0,
    fontVariantNumeric: "tabular-nums",
  },
  leftText: { fontSize: 18, fontWeight: 600, margin: 0, color: "rgba(255,255,255,0.8)" },
  leftButtons: { display: "flex", gap: 12, marginTop: 8 },
  goBackButton: {
    display: "flex", alignItems: "center", gap: 8,
    padding: "10px 20px", fontSize: 14, fontWeight: 500,
    color: "#fff", background: "rgba(255,255,255,0.08)",
    border: "1px solid rgba(255,255,255,0.2)", borderRadius: 10,
    cursor: "pointer", transition: "all 0.15s",
  },
  goBackError: {
    fontSize: 13, color: "rgba(248,113,113,0.9)", margin: 0,
  },
  goBackWaiting: {
    display: "flex", alignItems: "center", gap: 10,
    padding: "10px 20px", fontSize: 14, fontWeight: 500,
    color: "rgba(255,255,255,0.85)",
    background: "rgba(255,255,255,0.06)",
    border: "1px solid rgba(255,255,255,0.16)", borderRadius: 10,
  },
  goBackSpinner: {
    width: 14, height: 14, borderRadius: "50%",
    border: "2px solid rgba(255,255,255,0.25)",
    borderTopColor: "rgba(255,255,255,0.9)",
    animation: "spin 0.9s linear infinite",
  },
  goBackCancelLink: {
    padding: "6px 14px", fontSize: 12, fontWeight: 500,
    color: "rgba(255,255,255,0.55)", background: "transparent",
    border: "none", cursor: "pointer", textDecoration: "underline",
  },
  // Controls
  controls: {
    position: "absolute", bottom: 0, left: 0, right: 0,
    display: "flex", justifyContent: "center", gap: 12,
    padding: "20px 16px calc(env(safe-area-inset-bottom, 0px) + 20px)",
    background: "linear-gradient(transparent, rgba(0,0,0,0.7))",
    zIndex: 10,
  },
  controlButton: {
    display: "flex", flexDirection: "column", alignItems: "center", gap: 4,
    padding: "12px 14px", background: "rgba(255,255,255,0.12)", border: "none",
    borderRadius: 14, color: "#fff", cursor: "pointer", transition: "all 0.15s",
    backdropFilter: "blur(4px)", minWidth: 56,
  },
  likeActive: { background: "rgba(236,72,153,0.3)", color: "#f9a8d4" },
  partnerLikedHighlight: {
    background: "rgba(236,72,153,0.15)",
    boxShadow: "0 0 12px rgba(236,72,153,0.4)",
    animation: "pulse-like 1.5s ease-in-out infinite",
  } as React.CSSProperties,
  partnerLikedBadge: {
    position: "absolute" as const,
    top: -4,
    right: -4,
    width: 18,
    height: 18,
    borderRadius: "50%",
    background: "#ec4899",
    color: "#fff",
    fontSize: 11,
    fontWeight: 700,
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    lineHeight: 1,
  } as React.CSSProperties,
  controlLabel: { fontSize: 11, fontWeight: 500, opacity: 0.8 },
  endButton: {
    display: "flex", flexDirection: "column", alignItems: "center", gap: 4,
    padding: "12px 14px", background: "rgba(239,68,68,0.8)", border: "none",
    borderRadius: 14, color: "#fff", cursor: "pointer", transition: "all 0.15s",
    minWidth: 56,
  },
  // Match animation overlay (auto-dismiss)
  matchAnimOverlay: {
    position: "absolute", inset: 0, zIndex: 100,
    display: "flex", alignItems: "center", justifyContent: "center",
    pointerEvents: "none",
    animation: "match-fade 2s ease-out forwards",
  },
  matchAnimContent: {
    display: "flex", flexDirection: "column", alignItems: "center", gap: 12,
    animation: "match-pop 0.4s ease-out",
  },
  matchTitle: { fontSize: 24, fontWeight: 700, margin: 0, textShadow: "0 2px 8px rgba(0,0,0,0.5)" },
  // Wave
  waveOverlay: {
    position: "absolute", top: "30%", left: "50%",
    transform: "translateX(-50%)", zIndex: 50,
    pointerEvents: "none",
  },
  waveEmoji: {
    fontSize: 80,
    animation: "wave-float 2s ease-out forwards",
  },
};
