// "Connect your broker" — live Indian market data through the visitor's OWN broker account.
//
// The form is built from what the hub says each broker needs (API key, mobile, UCC, MPIN, TOTP …), so a new broker appears here
// without changing this file. Details can be remembered on THIS device only (browser storage), optionally locked with a passphrase,
// so the next visit signs in by itself. Every field says plainly whether it stays in the browser or is sent to the server.

import { useEffect, useMemo, useState } from 'preact/hooks';
import { Eye, EyeOff, Lock, ShieldCheck, Trash2, TriangleAlert } from 'lucide-preact';
import type { BrokerInfo, FieldSpec, SessionInfo } from '@shared/protocol';
import { WrongPassphrase, MIN_PASSPHRASE } from '../data/brokerStore';
import { ConnectError, FormError, validateForm, type FormProblem } from '../data/connect';
import { isTotpCode, isTotpSecret, secondsLeft, totpCode } from '../data/totp';
import type { PersonalState } from '../data/personal';
import { data, dialog, toast, useProviderStatus } from './store';
import { Dialog, FeedBadge } from './ui';

/** re-render whenever any of these sources change */
function useRefresh(...subs: Array<(cb: () => void) => () => void>): void {
  const [, setN] = useState(0);
  useEffect(() => {
    const offs = subs.map((s) => s(() => setN((n) => n + 1)));
    return () => offs.forEach((o) => o());
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
}

const istTime = (ms: number): string => new Date(ms).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });

/** "Today's code" shown next to an authenticator-secret field, computed in this browser */
function CodePreview({ secret }: { secret: string }) {
  const [now, setNow] = useState(() => Date.now());
  const [code, setCode] = useState('');
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);
  useEffect(() => {
    let live = true;
    totpCode(secret, now)
      .then((c) => live && setCode(c))
      .catch(() => live && setCode(''));
    return () => {
      live = false;
    };
  }, [secret, Math.floor(now / 30000)]);
  if (!code) return null;
  return (
    <span class="muted" style="font-size:11px">
      Code right now: <b style="font-family:var(--font-num);color:var(--text)">{code.slice(0, 3)} {code.slice(3)}</b> · changes in {secondsLeft(now)} s. Compare it with your authenticator app; if they differ, the secret was copied wrongly.
    </span>
  );
}

function FieldRow({ f, value, onChange, show, problem }: { f: FieldSpec; value: string; onChange: (v: string) => void; show: boolean; problem?: string }) {
  const hidden = (f.kind === 'secret' || f.kind === 'totp') && !show;
  const trimmed = value.trim();
  return (
    <div class="field">
      <label>
        {f.label}
        {f.required ? '' : ' (optional)'}
        <span class={`ftag ${f.stays === 'browser' ? 'local' : 'sent'}`}>{f.stays === 'browser' ? 'stays on this device' : 'sent to the server'}</span>
      </label>
      <input
        class="input"
        type={(hidden ? 'password' : 'text') as 'text'}
        inputMode={f.inputMode ?? 'text'}
        autocomplete="off"
        autocapitalize="off"
        spellcheck={false}
        placeholder={f.placeholder}
        maxLength={f.maxLen ?? 4096}
        value={value}
        onInput={(e) => onChange((e.currentTarget as HTMLInputElement).value)}
      />
      <span class="muted" style="font-size:11px">{f.help}</span>
      {f.kind === 'totp' && trimmed && !isTotpCode(trimmed) && isTotpSecret(trimmed) ? <CodePreview secret={trimmed} /> : null}
      {f.kind === 'totp' && isTotpCode(trimmed) ? <span class="muted" style="font-size:11px">One-time code — used now and never saved. To skip typing it on later visits, paste the authenticator secret here instead.</span> : null}
      {problem ? <span class="down" style="font-size:12px">{problem}</span> : null}
    </div>
  );
}

function phaseNote(st: PersonalState, name: string): { text: string; bad: boolean } | null {
  switch (st.phase) {
    case 'rejected':
      return { text: `${name} refused the saved details last time. They will not be retried automatically (that could lock your account) — check them below and press Connect.`, bad: true };
    case 'needs_code':
      return { text: `Your saved ${name} details need a fresh authenticator code — type it below and press Connect. Pasting the authenticator secret instead lets later visits sign in by themselves.`, bad: false };
    case 'failed':
      return st.message ? { text: st.message, bad: true } : null;
    default:
      return null;
  }
}

export function ConnectDialog() {
  const client = data.india.client;
  const personal = data.personal;
  const vault = personal.vault;
  const status = useProviderStatus(data.india);
  useRefresh((cb) => client.onChange(cb), (cb) => personal.onChange(cb), (cb) => vault.onChange(cb));

  const [session, setSession] = useState<SessionInfo | null>(client.session);
  const [loaded, setLoaded] = useState(false);
  const [catalog, setCatalog] = useState<BrokerInfo[] | null>(null);
  const [catalogErr, setCatalogErr] = useState('');
  const [sel, setSel] = useState('');
  const [values, setValues] = useState<Record<string, string>>({});
  const [show, setShow] = useState(false);
  const [remember, setRemember] = useState(vault.persistent);
  const [lock, setLock] = useState(false);
  const [pass, setPass] = useState('');
  const [unlockPass, setUnlockPass] = useState('');
  const [busy, setBusy] = useState(false);
  const [submitted, setSubmitted] = useState(false);
  const [err, setErr] = useState('');
  const [unlockErr, setUnlockErr] = useState('');
  const [code, setCode] = useState('');
  const [codeErr, setCodeErr] = useState('');

  // session + broker list
  useEffect(() => {
    let live = true;
    void client.refreshSession().then((s) => {
      if (!live) return;
      setSession(s);
      setLoaded(true);
    });
    personal
      .catalogue()
      .then((c) => live && setCatalog(c))
      .catch((e) => live && setCatalogErr(e instanceof Error ? e.message : 'Could not load the broker list.'));
    return () => {
      live = false;
    };
  }, [client, personal]);

  const live = client.session ?? session;
  const connected = live?.connected;
  const info = useMemo(() => catalog?.find((b) => b.id === sel), [catalog, sel]);

  // first selection: the broker used last, else the connected one, else the first on offer
  useEffect(() => {
    if (!catalog || catalog.length === 0 || sel) return;
    const want = [personal.state.broker, vault.last(), connected?.broker].find((id) => id && catalog.some((b) => b.id === id));
    setSel((cur) => cur || (want ?? catalog[0].id)); // never override a choice made while this effect was waiting to run
  }, [catalog, sel]);

  // choosing a broker: start from what is saved on this device for it (if readable without a passphrase)
  const savedHere = !!sel && vault.has(sel);
  const readable = !!sel && vault.isReadable(sel);
  const locked = savedHere && !readable;
  useEffect(() => {
    if (!sel) return;
    setErr('');
    setSubmitted(false);
    setUnlockErr('');
    setValues({});
    setLock(vault.isEncrypted(sel));
    if (vault.has(sel) && vault.isReadable(sel)) {
      let live = true;
      void vault.open(sel).then((v) => live && v && setValues(v));
      return () => {
        live = false;
      };
    }
  }, [sel]);

  const problems: FormProblem[] = info && submitted ? validateForm(info, values) : [];
  const problemOf = (k: string) => problems.find((p) => p.key === k)?.message;
  const phase = info ? phaseNote(personal.state.broker === info.id ? personal.state : { phase: vault.summary().find((s) => s.broker === info.id)?.rejectedAt !== undefined ? 'rejected' : 'idle' }, info.name) : null;

  const close = () => (dialog.value = null);

  const done = async () => {
    setSession(await client.refreshSession());
  };

  const connect = async () => {
    if (!info) return;
    setSubmitted(true);
    setErr('');
    if (validateForm(info, values).length > 0) return;
    setBusy(true);
    try {
      const r = await personal.signIn(info, values, { remember, passphrase: remember && lock ? pass : undefined });
      await done();
      toast(`Connected to ${r.connected.name}`, r.connected.feedNote);
      if (remember && r.saved === false) toast('Could not save on this device', 'The browser refused to keep the details (private window or storage blocked). You will need to enter them again next time.', 'warn');
      else if (remember && r.saved && !r.reusable) toast('Saved — but next visit needs a fresh code', 'A one-time code cannot be saved. Paste your authenticator secret instead to sign in without typing.', 'info', 9000);
      close();
    } catch (e) {
      if (e instanceof FormError) {
        setSubmitted(true);
        if (e.problems.some((p) => p.key === 'passphrase')) setErr(e.problems.find((p) => p.key === 'passphrase')!.message);
      } else if (e instanceof ConnectError) setErr(e.message);
      else setErr(e instanceof Error ? e.message : 'Sign-in failed.');
    } finally {
      setBusy(false);
    }
  };

  const unlockSaved = async () => {
    if (!sel || !unlockPass) return;
    setBusy(true);
    setUnlockErr('');
    try {
      await personal.unlock(unlockPass, sel);
      await done();
      const v = await vault.open(sel);
      if (v) setValues(v);
      if (client.session?.connected) {
        toast(`Connected to ${client.session.connected.name}`);
        close();
      }
    } catch (e) {
      setUnlockErr(e instanceof WrongPassphrase ? 'That passphrase did not open the saved details.' : e instanceof Error ? e.message : 'Could not sign in.');
      if (!(e instanceof WrongPassphrase)) {
        const v = await vault.open(sel).catch(() => null); // the passphrase was right: show the details so they can be fixed
        if (v) setValues(v);
      }
    } finally {
      setBusy(false);
    }
  };

  const disconnect = async () => {
    setBusy(true);
    await personal.signOut();
    await done();
    setBusy(false);
    toast('Disconnected', 'Your saved details are still on this device.');
  };

  const forget = () => {
    if (!sel) return;
    personal.forget(sel);
    setValues({});
    setLock(false);
    setPass('');
    toast('Saved details removed from this device');
  };

  const unlockOwner = async () => {
    setBusy(true);
    setCodeErr('');
    const ok = await client.unlock(code.trim());
    setBusy(false);
    if (ok) {
      await done();
      toast('Indian feed unlocked');
      close();
    } else setCodeErr('That code was not accepted.');
  };

  const personalOn = !!live?.personalLogin;

  return (
    <Dialog title="Indian market feed" onClose={close}>
      <div class="dialog-body" style="display:flex;flex-direction:column;gap:12px">
        <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
          <FeedBadge status={status} />
          <span class="muted">{status?.detail}</span>
        </div>

        {!loaded ? (
          <div class="spinner" />
        ) : !live ? (
          <>
            <p style="margin:0">
              Live NSE / BSE prices need the <b>ZeroTerminal feed hub</b> — a small Node server that signs in to your broker for you (browsers can't talk to a broker's live stream directly).
            </p>
            <p class="muted" style="margin:0">
              It isn't reachable from this page. Start it with <code>npm run start</code> (see README → “Indian market data”), or open the app from the hub's own address. Crypto and the Demo feed work without it.
            </p>
          </>
        ) : (
          <>
            {live.mock ? <div class="note-box" style="margin:0">The hub is running its built-in MOCK broker — prices are simulated, never real.</div> : null}

            {live.needsCode ? (
              <div class="field">
                <label>Shared-feed access code</label>
                <div style="display:flex;gap:8px">
                  <input class="input" style="flex:1" type="password" autocomplete="off" value={code} onInput={(e) => setCode((e.currentTarget as HTMLInputElement).value)} onKeyDown={(e) => e.key === 'Enter' && code && void unlockOwner()} />
                  <button class="btn primary" disabled={busy || !code} onClick={() => void unlockOwner()}>
                    Unlock
                  </button>
                </div>
                {codeErr ? <span class="down" style="font-size:12px">{codeErr}</span> : null}
                <span class="muted" style="font-size:11px">The owner of this server shares their own broker feed with people who have this code.</span>
              </div>
            ) : null}

            {live.loginUrl ? (
              <a class="btn primary" style="text-decoration:none;align-self:flex-start" href={live.loginUrl}>
                Log in with Angel One
              </a>
            ) : null}

            {connected ? (
              <div class="conn-card">
                <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
                  <ShieldCheck size={16} class="up" />
                  <b>Connected: {connected.name}</b>
                  <span class="muted">{connected.label}</span>
                  <span style="flex:1" />
                  <button class="btn" disabled={busy} onClick={() => void disconnect()}>
                    Disconnect
                  </button>
                </div>
                {connected.feedNote ? <span class="muted" style="font-size:12px">{connected.feedNote}</span> : null}
                {connected.expiresAt ? <span class="muted" style="font-size:12px">This login ends around {istTime(connected.expiresAt)}. {vault.has(connected.broker) ? 'Your saved details sign in again by themselves when it does.' : ''}</span> : null}
              </div>
            ) : null}

            {personalOn ? (
              !catalog && !catalogErr ? (
                <div class="spinner" />
              ) : catalogErr ? (
                <div class="note-box" style="margin:0"><TriangleAlert size={14} />{catalogErr}</div>
              ) : catalog && catalog.length === 0 ? (
                <p class="muted" style="margin:0">Connecting your own broker is switched off on this server.</p>
              ) : (
                <>
                  <div class="field">
                    <label>{connected ? 'Switch broker' : 'Connect your own broker'}</label>
                    <div class="seg wrap" role="tablist">
                      {catalog!.map((b) => (
                        <button key={b.id} role="tab" aria-selected={sel === b.id} class={sel === b.id ? 'on' : ''} onClick={() => setSel(b.id)}>
                          {b.name}
                          {vault.has(b.id) ? <span class="dot-saved" title="details saved on this device" /> : null}
                        </button>
                      ))}
                    </div>
                  </div>

                  {info ? (
                    <div class="broker-panel">
                      <div>
                        <b>{info.name}</b> <span class="muted">— {info.tagline}</span>
                      </div>
                      <dl class="facts">
                        <dt>Cost</dt>
                        <dd>{info.cost}</dd>
                        <dt>Prices</dt>
                        <dd>{info.feed === 'stream' ? 'Live tick stream' : 'Near-live — asked for every second or so, not tick-by-tick'}</dd>
                        <dt>Login lasts</dt>
                        <dd>{info.loginLife}</dd>
                      </dl>
                      <details>
                        <summary>Where do I find these values?</summary>
                        <ol class="steps">
                          {info.steps.map((s, i) => (
                            <li key={i}>{s}</li>
                          ))}
                        </ol>
                        <a href={info.docsUrl} target="_blank" rel="noopener noreferrer" class="muted" style="font-size:12px">
                          {info.name} documentation ↗
                        </a>
                      </details>

                      {phase ? (
                        <div class="note-box" style="margin:0">
                          <TriangleAlert size={14} />
                          {phase.text}
                        </div>
                      ) : null}

                      {locked ? (
                        <div class="field unlock-box">
                          <label>
                            <Lock size={12} /> Saved details are locked with your passphrase
                          </label>
                          <div style="display:flex;gap:8px">
                            <input class="input" style="flex:1" type="password" autocomplete="off" placeholder="Your passphrase" value={unlockPass} onInput={(e) => setUnlockPass((e.currentTarget as HTMLInputElement).value)} onKeyDown={(e) => e.key === 'Enter' && void unlockSaved()} />
                            <button class="btn primary" disabled={busy || !unlockPass} onClick={() => void unlockSaved()}>
                              Unlock &amp; connect
                            </button>
                          </div>
                          {unlockErr ? <span class="down" style="font-size:12px">{unlockErr}</span> : null}
                          <span class="muted" style="font-size:11px">Forgot it? Use “Forget saved details” below and enter them again — the passphrase can't be recovered.</span>
                        </div>
                      ) : (
                        <>
                          {info.anyOf && info.anyOf.length > 0 ? (
                            <span class="muted" style="font-size:12px">
                              Fill in at least one of: {info.anyOf.map((k) => info.fields.find((f) => f.key === k)?.label ?? k).join(' or ')}.
                            </span>
                          ) : null}
                          {problemOf('anyOf') ? <span class="down" style="font-size:12px">{problemOf('anyOf')}</span> : null}
                          <label class="check">
                            <input type="checkbox" checked={show} onChange={() => setShow(!show)} />
                            {show ? <Eye size={13} /> : <EyeOff size={13} />} Show what I type
                          </label>
                          {info.fields.map((f) => (
                            <FieldRow key={f.key} f={f} value={values[f.key] ?? ''} onChange={(v) => setValues((cur) => ({ ...cur, [f.key]: v }))} show={show} problem={problemOf(f.key)} />
                          ))}

                          <div class="remember">
                            <label class="check">
                              <input type="checkbox" checked={remember} disabled={!vault.persistent} onChange={() => setRemember(!remember)} />
                              Remember on this device (so I don't have to fill this again)
                            </label>
                            {!vault.persistent ? (
                              <span class="down" style="font-size:12px">This browser is not keeping data for this site (private window or storage blocked), so nothing can be remembered.</span>
                            ) : (
                              <span class="muted" style="font-size:11px">
                                Kept in this browser's own storage — never uploaded. Anyone who can use this browser profile could read it, so tick this only on your own phone or computer
                                {vault.canEncrypt ? ', or lock it with a passphrase below' : ''}. Unticking removes anything already saved for {info.name}.
                              </span>
                            )}
                            {remember && vault.persistent && vault.canEncrypt ? (
                              <>
                                <label class="check">
                                  <input type="checkbox" checked={lock} onChange={() => setLock(!lock)} />
                                  Lock saved details with a passphrase
                                </label>
                                {lock ? (
                                  <div class="field">
                                    <input class="input" type="password" autocomplete="new-password" placeholder={`Passphrase (at least ${MIN_PASSPHRASE} characters)`} value={pass} onInput={(e) => setPass((e.currentTarget as HTMLInputElement).value)} />
                                    <span class="muted" style="font-size:11px">Asked once each time you open the app, then sign-in is automatic. It is never stored anywhere, so it can't be recovered if you forget it.</span>
                                  </div>
                                ) : null}
                              </>
                            ) : null}
                          </div>

                          {err ? (
                            <div class="note-box" style="margin:0">
                              <TriangleAlert size={14} />
                              <span>{err}</span>
                            </div>
                          ) : null}

                          <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">
                            <button class="btn primary" disabled={busy} onClick={() => void connect()}>
                              {busy ? 'Connecting…' : connected ? `Reconnect with ${info.name}` : `Connect ${info.name}`}
                            </button>
                            {savedHere ? (
                              <button class="btn danger" disabled={busy} onClick={forget}>
                                <Trash2 size={13} /> Forget saved details
                              </button>
                            ) : null}
                          </div>
                        </>
                      )}
                      {locked ? (
                        <button class="btn danger" style="align-self:flex-start" disabled={busy} onClick={forget}>
                          <Trash2 size={13} /> Forget saved details
                        </button>
                      ) : null}

                      {info.caveats.length > 0 ? (
                        <div class="note-box" style="margin:0;flex-direction:column;gap:4px">
                          {info.caveats.map((c, i) => (
                            <span key={i}>• {c}</span>
                          ))}
                          <span>• Written from {info.name}'s published documentation{info.verified === 'none' ? ' — not even checked against it' : ''}; not yet tried against a live account. If prices look wrong or don't arrive, tell the owner.</span>
                        </div>
                      ) : null}
                    </div>
                  ) : null}

                  <p class="muted" style="margin:0;font-size:12px">
                    <b>Who sees what:</b> when you press Connect, the values marked “sent to the server” travel over HTTPS to this ZeroTerminal server, which uses them to sign in to your broker and keeps them in its memory only while you're connected — never on disk, never in logs. Only connect through a server you run yourself or fully trust. Authenticator secrets are turned into a 6-digit code here in your browser; the secret itself is never sent.
                  </p>
                </>
              )
            ) : !live.needsCode && !live.loginUrl ? (
              <p class="muted" style="margin:0">Live data on this server comes from the owner's broker login. Keys and passwords never belong in this web page — they live in the server's environment variables.</p>
            ) : null}
          </>
        )}
      </div>
    </Dialog>
  );
}
