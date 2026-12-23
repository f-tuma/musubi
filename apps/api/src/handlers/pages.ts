import { ACCOUNT_NOT_READY } from "@musubi/auth";
import { Request, Response } from "express";

// Self-hosted auth pages, served by the API from its own origin (like the
// invite page in federation.ts). The emailed links point here — no dependency
// on the central musubi.pro website. The token is read client-side from the
// query string and sent only in the fetch body, so it's never interpolated
// into server HTML (no XSS), and the POSTs are same-origin (no CORS; Better
// Auth trusts its own baseURL origin).

const SHELL = (title: string, body: string, script: string) => `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<style>
  :root{--bg:#0c0c0e;--card:#141416;--fg:#e8e4d9;--muted:#a09c92;--faint:#6b6b75;--line:#26262b;--accent:#c8553d;--moss:#a8b5a0}
  *{box-sizing:border-box}
  body{font-family:system-ui,-apple-system,'Segoe UI',Roboto,sans-serif;background:var(--bg);color:var(--fg);margin:0;min-height:100vh;display:grid;place-items:center;padding:24px;line-height:1.6}
  .card{width:100%;max-width:420px}
  .eyebrow{font-family:ui-monospace,monospace;font-size:11px;letter-spacing:.18em;color:var(--faint);text-transform:uppercase;margin-bottom:14px}
  h1{font-size:26px;font-weight:600;margin:0 0 12px}
  p.lead{color:var(--muted);font-size:14px;margin:0 0 28px}
  label{display:block;font-size:12px;letter-spacing:.04em;color:var(--muted);margin-bottom:8px}
  input{width:100%;background:#0e0e12;border:1px solid var(--line);border-radius:8px;padding:12px 14px;font-size:14px;color:var(--fg);outline:none;margin-bottom:18px}
  input:focus{border-color:var(--muted)}
  button{width:100%;border:none;border-radius:8px;padding:13px;font-size:14px;font-weight:500;cursor:pointer;color:#fff}
  button.go{background:var(--fg);color:var(--bg)}
  button.danger{background:var(--accent)}
  button:disabled{opacity:.5;cursor:default}
  a.btn{display:block;text-align:center;background:var(--fg);color:var(--bg);border-radius:8px;padding:13px;font-size:14px;font-weight:500;text-decoration:none}
  .err{color:var(--accent);font-size:13px;margin:0 0 16px}
  .warn{background:#0e0e12;border:1px solid var(--line);border-radius:8px;padding:16px 18px;margin:0 0 24px;font-size:14px;color:var(--fg)}
  .warn ul{margin:8px 0 0;padding-left:18px;color:var(--muted)}
  .ok{color:var(--moss);font-size:15px}
  .hidden{display:none!important}
  footer{margin-top:32px;font-size:13px;color:var(--faint)}
  footer a{color:var(--muted)}
  .warn a{color:var(--fg)}
</style></head>
<body><div class="card">${body}</div>
<script>${script}</script>
</body></html>`;

/**
 * Turns the outcomes of `POST /api/v1/users/delete/confirm` into sentences.
 *
 * One line per provider, built with `textContent` and links from this fixed
 * table only, so nothing the server sent is ever read as markup. A provider
 * that confirmed the withdrawal needs no action; for every other outcome the
 * person is told where to remove Musubi's access themselves.
 */
const PROVIDER_RESULT_SCRIPT = `
    var PROVIDERS={
      google:{name:'Google',links:[['Google Account, third-party access','https://myaccount.google.com/permissions']]},
      apple:{name:'Apple',links:[['Apple Account, Sign in with Apple','https://account.apple.com']]},
      microsoft:{name:'Microsoft',links:[['Personal account','https://account.live.com/consent/Manage'],['Work or school account','https://myapps.microsoft.com']]},
      caldav:{name:'Calendar passwords',links:[['Apple app-specific passwords','https://account.apple.com']]}
    };
    var DONE={withdrawn:1,already_invalid:1};
    function providerLine(key,outcomes){
      var info=PROVIDERS[key];if(!info)return null;
      var done=0,shared=0;outcomes.forEach(function(o){if(DONE[o])done++;if(o==='shared'||o==='reconnected')shared++});
      var li=document.createElement('li'),text;
      if(done===outcomes.length){li.textContent=info.name+': Musubi\u2019s access has been withdrawn.';return li}
      if(key==='microsoft')text='Microsoft does not let an app withdraw its own access. Remove Musubi here: ';
      else if(key==='caldav')text='Musubi cannot withdraw a calendar password. Remove the app-specific password, or change the password at your calendar provider: ';
      else if(shared)text=info.name+': access was left in place, because another Musubi account on this server uses the same '+info.name+' account. To remove it anyway: ';
      else text=info.name+': Musubi could not withdraw its access'+(done?' for every connected account':'')+'. Remove it here: ';
      li.appendChild(document.createTextNode(text));
      info.links.forEach(function(link,i){
        if(i)li.appendChild(document.createTextNode(' \u00b7 '));
        var a=document.createElement('a');a.href=link[1];a.textContent=link[0];a.rel='noopener noreferrer';a.target='_blank';li.appendChild(a);
      });
      return li;
    }
    function showUnknown(){
      var ul=document.getElementById('providers'),li=document.createElement('li');
      li.appendChild(document.createTextNode('Musubi could not check its access at your providers. If you connected an account, remove Musubi there: '));
      ['google','apple','microsoft'].forEach(function(key,i){
        if(i)li.appendChild(document.createTextNode(' \u00b7 '));
        var a=document.createElement('a');a.href=PROVIDERS[key].links[0][1];a.textContent=PROVIDERS[key].name;a.rel='noopener noreferrer';a.target='_blank';li.appendChild(a);
      });
      ul.appendChild(li);document.getElementById('access').classList.remove('hidden');
    }
    function showProviders(list){
      var by={};list.forEach(function(e){if(e&&typeof e.provider==='string'&&typeof e.outcome==='string'&&Object.prototype.hasOwnProperty.call(PROVIDERS,e.provider))(by[e.provider]=by[e.provider]||[]).push(e.outcome)});
      var ul=document.getElementById('providers'),any=false;
      Object.keys(PROVIDERS).forEach(function(key){if(!by[key])return;var li=providerLine(key,by[key]);if(li){ul.appendChild(li);any=true}});
      if(any)document.getElementById('access').classList.remove('hidden');
    }`;

export function handlerResetPasswordPage(_req: Request, res: Response) {
  const body = `
    <div class="eyebrow">パスワード · Account</div>
    <h1>Reset your password</h1>
    <p class="lead" id="lead">Choose a new password for your Musubi account. This link expires after 1 hour.</p>
    <form id="form">
      <label for="pw">New password</label>
      <input id="pw" type="password" autocomplete="new-password" minlength="8" placeholder="At least 8 characters" required>
      <label for="pw2">Confirm new password</label>
      <input id="pw2" type="password" autocomplete="new-password" placeholder="Repeat password" required>
      <p class="err hidden" id="err" role="alert"></p>
      <button class="go" type="submit">Set new password</button>
    </form>
    <div class="ok hidden" id="done">Password updated. You can now sign in to Musubi with your new password.</div>
    <footer>Didn't request this? You can ignore this page — nothing changes unless you set a new password.</footer>`;
  const script = `
    var p=new URLSearchParams(location.search),token=p.get('token');
    var form=document.getElementById('form'),err=document.getElementById('err');
    function fail(m){err.textContent=m;err.classList.remove('hidden')}
    form.addEventListener('submit',async function(e){
      e.preventDefault();err.classList.add('hidden');
      var pw=document.getElementById('pw').value,pw2=document.getElementById('pw2').value;
      if(pw.length<8)return fail('Password must be at least 8 characters.');
      if(pw!==pw2)return fail('Passwords do not match.');
      if(!token)return fail('This reset link is invalid or incomplete. Request a new one from the app.');
      var b=form.querySelector('button');b.disabled=true;b.textContent='Updating…';
      try{
        var r=await fetch('/api/auth/reset-password',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({token:token,newPassword:pw})});
        if(!r.ok){var d=await r.json().catch(function(){return{}});throw new Error(d.message||'Something went wrong. Please try again.')}
        form.classList.add('hidden');document.getElementById('lead').classList.add('hidden');document.getElementById('done').classList.remove('hidden');
      }catch(x){fail(x.message||'Something went wrong.');b.disabled=false;b.textContent='Set new password'}
    });`;
  res.status(200).type("html").send(SHELL("Reset password — Musubi", body, script));
}

export function handlerDeleteAccountPage(_req: Request, res: Response) {
  const body = `
    <div class="eyebrow">アカウント削除 · Account</div>
    <h1>Confirm account deletion</h1>
    <p class="lead" id="lead">Deleting your Musubi account is permanent and cannot be undone. This link expires after 1 hour.</p>
    <div class="warn" id="warn">What gets deleted:
      <ul>
        <li>Your account and login credentials</li>
        <li>All calendars, events, and notes</li>
        <li>Shared calendar access for everyone you invited</li>
        <li>Connected external calendar credentials</li>
      </ul>
      <p style="margin:12px 0 0;color:var(--muted)">Musubi also withdraws its access at Google and Apple. Where Musubi holds no Apple token, as after Sign in with Apple from an older version of the iOS app, that is not possible; the next page then says where to remove it. If another Musubi server is connected to the same Google account through the same Google app, it loses that access too and has to be connected again.</p>
    </div>
    <p class="err hidden" id="err" role="alert"></p>
    <button class="danger" id="go" type="button">Delete my account permanently</button>
    <div class="hidden" id="done">
      <p class="ok">Your account and all associated data have been permanently deleted.</p>
      <div class="warn hidden" id="access"><strong>Access at your providers</strong><ul id="providers"></ul></div>
    </div>
    <footer>Changed your mind? Just close this page — nothing is deleted unless you press the button.</footer>`;
  const script = `
    var p=new URLSearchParams(location.search),token=p.get('token');
    var go=document.getElementById('go'),err=document.getElementById('err');
    function fail(m){err.textContent=m;err.classList.remove('hidden')}
    ${PROVIDER_RESULT_SCRIPT}
    go.addEventListener('click',async function(){
      err.classList.add('hidden');
      if(!token)return fail('This deletion link is invalid or incomplete. Start again from the app.');
      go.disabled=true;go.textContent='Deleting…';
      try{
        var r=await fetch('/api/v1/users/delete/confirm',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({token:token})});
        if(!r.ok){var d=await r.json().catch(function(){return{}});throw new Error(d.error||'Something went wrong. Please try again.')}
        var result=await r.json().catch(function(){return{}});
        if(result.providersUnknown)showUnknown();else showProviders(Array.isArray(result.providers)?result.providers:[]);
        document.getElementById('lead').classList.add('hidden');document.getElementById('warn').classList.add('hidden');go.classList.add('hidden');document.getElementById('done').classList.remove('hidden');
      }catch(x){fail(x.message||'Something went wrong.');go.disabled=false;go.textContent='Delete my account permanently'}
    });`;
  res.status(200).type("html").send(SHELL("Confirm account deletion — Musubi", body, script));
}

/**
 * Where the verification link lands when nobody asked for anywhere else.
 *
 * Better Auth has already done the work by the time this renders — the address
 * is confirmed and the browser that signed up is signed in; any other has to
 * sign in. This page has one job: tell the person it worked and get them into
 * whichever Musubi they came from. On a full-stack deployment "Open Musubi" is
 * the calendar on this same origin; on an API-only server it is the app.
 *
 * A link that was refused lands here too, with `error` in the address, and one
 * that ended the account's password with `password=ended`.
 */
export function handlerEmailVerifiedPage(req: Request, res: Response) {
  if (req.query.error === ACCOUNT_NOT_READY.code) {
    const body = `
    <div class="eyebrow">準備中 · Account</div>
    <h1>Your account is not ready yet</h1>
    <p class="lead">${ACCOUNT_NOT_READY.message} Until it expires, the link in your email still works.</p>`;
    res.status(423).type("html").send(SHELL("Account not ready — Musubi", body, ""));
    return;
  }
  if (req.query.error !== undefined) {
    const body = `
    <div class="eyebrow">無効 · Account</div>
    <h1>This link no longer works</h1>
    <p class="lead">Nothing was changed. Sign in to Musubi and ask for a new link.</p>
    <a class="btn" href="/">Open Musubi</a>
    <footer>Using the phone app? <a href="musubi://">Open it here</a>.</footer>`;
    res.status(400).type("html").send(SHELL("Link no longer works — Musubi", body, ""));
    return;
  }
  const next = req.query.password === "ended"
    ? "This address was used to sign up more than once, so neither password works now. Set a new one with “Forgot password”."
    : "Open Musubi to continue.";
  const body = `
    <div class="eyebrow">確認済み · Account</div>
    <h1>Email confirmed</h1>
    <p class="lead">Your address is verified. ${next}</p>
    <a class="btn" href="/">Open Musubi</a>
    <footer>Using the phone app? <a href="musubi://">Open it here</a>.</footer>`;
  // No script: everything already happened server-side, and a page that does
  // nothing should not ship a line of JavaScript to prove it.
  res.status(200).type("html").send(SHELL("Email confirmed — Musubi", body, ""));
}
