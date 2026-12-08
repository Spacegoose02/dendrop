import { useEffect, useState } from "react";
import type { AuthInfo, Me } from "@dendrop/shared";
import { ApiError, getAuthInfo, getMe } from "./api.ts";
import { clearBoot, loadBoot } from "./boot.ts";
import { clearMessages } from "./messageStore.ts";
import { clearDrafts } from "./drafts.ts";
import { Login } from "./Login.tsx";
import { Shell } from "./Shell.tsx";

type State = { kind: "loading" } | { kind: "error"; message: string } | { kind: "signedOut"; info: AuthInfo } | { kind: "signedIn"; me: Me };

/** The same raccoon index.html shows before the app's code loads, so nothing jumps. */
export function Splash() {
  return (
    <div className="dd-splash" role="status">
      <img src="/favicon.svg" width={88} height={88} alt="" />
      <span>Waking up the den…</span>
    </div>
  );
}

export function App() {
  // Signed in last time on this device: show what was there right away, and check with the
  // server in the background instead of waiting on it.
  const [state, setState] = useState<State>(() => {
    const boot = loadBoot();
    return boot ? { kind: "signedIn", me: boot.me } : { kind: "loading" };
  });

  const load = async (showingSaved: boolean) => {
    try {
      const me = await getMe();
      setState({ kind: "signedIn", me });
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        clearBoot();
        clearDrafts();
        void clearMessages();
        try {
          setState({ kind: "signedOut", info: await getAuthInfo() });
        } catch (e) {
          setState({ kind: "error", message: (e as Error).message });
        }
      } else if (!showingSaved) setState({ kind: "error", message: (err as Error).message });
      // Showing saved chats and the server can't be reached: keep showing them; the gateway
      // keeps trying and loads everything once it's back.
    }
  };

  useEffect(() => {
    void load(state.kind === "signedIn");
  }, []);

  const signedOut = () => {
    clearBoot();
    clearDrafts();
    void clearMessages();
    setState({ kind: "loading" });
    void load(false);
  };

  switch (state.kind) {
    case "loading":
      return <Splash />;
    case "error":
      return <div className="center error">Can't reach the Dendrop server: {state.message}</div>;
    case "signedOut":
      return <Login info={state.info} onSignedIn={(me) => setState({ kind: "signedIn", me })} />;
    case "signedIn":
      // A different account (or new encryption keys) starts Shell over with the right one.
      return <Shell key={`${state.me.id}:${state.me.publicKey ?? ""}`} me={state.me} onSignedOut={signedOut} />;
  }
}
