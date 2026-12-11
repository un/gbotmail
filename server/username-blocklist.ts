// The Big Username Blocklist, filtered to valid local parts. See THIRD_PARTY_NOTICES.md.
const systemNames = `
400 401 403 404 405 406 407 408 409 410 411 412 413 414 415 416 417 421 422 423 424 426 428 429 431 500
501 502 503 504 505 506 507 508 509 510 511 about about-us abuse access account accounts ad add admin
administration administrator ads advertise advertising aes128-ctr aes128-gcm aes192-ctr aes256-ctr
aes256-gcm affiliate affiliates ajax alert alerts alpha amp analytics api app apps asc assets atom auth
authentication authorize autoconfig autodiscover avatar backup banner banners bbs beta billing billings
blog blogs board bookmark bookmarks broadcasthost business buy cache calendar campaign captcha careers
cart cas categories category cdn cgi cgi-bin chacha20-poly1305 change channel channels chart chat
checkout clear client close cloud cms com comment comments community compare compose config connect
contact contest cookies copy copyright count cp cpanel create css curve25519-sha256 customer customers
customize dashboard db deals debug delete desc destroy dev developer developers
diffie-hellman-group14-sha1 disconnect discuss dns dns0 dns1 dns2 dns3 dns4 docs documentation domain
download downloads downvote draft drop ecdh-sha2-nistp256 ecdh-sha2-nistp384 ecdh-sha2-nistp521 edit
editor email enterprise error errors event events example exception exit explore export extensions false
family faq faqs features feed feedback feeds file files filter follow follower followers following fonts
forgot forgot-password forgotpassword form forms forum forums friend friends ftp get git go graphql
group groups guest guidelines guides head header help hide hmac-sha hmac-sha1 hmac-sha1-etm
hmac-sha2-256 hmac-sha2-256-etm hmac-sha2-512 hmac-sha2-512-etm home host hosting hostmaster htpasswd
http httpd https icons images imap img import index info insert investors invitations invite invites
invoice is isatap issues it jobs join js json learn legal license licensing like limit live load local
localdomain localhost lock login logout lost-password m mail mail0 mail1 mail2 mail3 mail4 mail5 mail6
mail7 mail8 mail9 mailer-daemon mailerdaemon map marketing marketplace master me media member members
message messages metrics mis mobile moderator modify more mx mx1 my net network new news newsletter
newsletters next nil no-reply nobody noc none noreply notification notifications ns ns0 ns1 ns2 ns3 ns4
ns5 ns6 ns7 ns8 ns9 null oauth oauth2 offer offers online openid order orders overview owa owner page
pages partners passwd password pay payment payments paypal photo photos pixel plans plugins policies
policy pop pop3 popular portal portfolio post postfix postmaster poweruser preferences premium press
previous pricing print privacy privacy-policy private prod product production profile profiles project
projects promo public purchase put quota redirect reduce refund refunds register registration remove
replies reply report request request-password reset reset-password response return returns review
reviews root rootuser rsa-sha2-2 rsa-sha2-512 rss rules sales save script sdk search secure security
select services session sessions settings setup share shift shop signin signup site sitemap sites smtp
sort source sql ssh ssh-rsa ssl ssladmin ssladministrator sslwebmaster stage staging stat static
statistics stats status store style styles stylesheet stylesheets subdomain subscribe sudo super
superuser support survey sync sysadmin system tablet tag tags team telnet terms terms-of-use test
testimonials theme themes today tools topic topics tour training translate translations trending trial
true umac-128 umac-128-etm umac-64 umac-64-etm undefined unfollow unlike unsubscribe update upgrade
usenet user username users uucp var verify video view void vote vpn webmail webmaster website widget
widgets wiki wpad write www www-data www1 www2 www3 www4 you yourname yourusername zlib
`;

// Additional mailbox, staff and abuse terms covered by the Uninbox signup policy.
const protectedNames = `
accounting administrators anonymous bot bounce bounces ceo cfo chiefexecutiveofficer cmo company coo corp
corporation creator cto default department departments design designs director dmarc domainname domains
experience finance founder founders hello hr humanresources internal investigation investigations investor
manager moderators official operation operations otp owners passkey passkeys pr president publicrelations
rebortbot recovery reportbot sftp spam staff supervisor supportbot teams ticket ticketbot ticketsupport
train un unboarding unproprietarycorporation vicepresident visitor vp webadmin webbot webserver
fag faggot nigga nigger retard whore
`;

// Product and organization names used on their own or with an official role.
const brands = new Set(
  `
gbot gbotemail gbotmail grok grokbot xai cursor anthropic openai resend u22n uninbox unproprietary
adobe airbnb amazon android angular apache apple astro auth0 canonical chrome chromium cloudflare
digitalocean discord docker elixir eslint facebook figma firefox flatpak flyio gatsby github gitlab gmail
gnome google graphql hashicorp haskel haskell heroku instagram intel javascript jenkins jetbrains kotlin
kubernetes linkedin linode linux macos mastodon microsoft mongodb mozilla mysql netflix netlify nextjs
nginx nodejs notion nvidia ocaml oracle outlook paypal prettier prisma python railway react reddit redis
redhat salesforce samsung shopify slack snapchat snapcraft spline spotify stackoverflow steam stripe
supabase svelte tailwind tiktok twilio twitch twitter typescript ubuntu unity unreal valve vercel vscode
vuejs webflow windows wordpress youtube
`
    .trim()
    .split(/\s+/),
);

const roles = `
abuse account accounts admin administrator alerts auth billing contact help helpdesk login mail noreply
notifications official otp payments postmaster privacy recovery sales security staff support team verify
verification
`
  .trim()
  .split(/\s+/);

const compact = (name: string) => name.toLowerCase().replace(/[-_]/g, "");
const reserved = new Set((systemNames + protectedNames).trim().split(/\s+/).map(compact));

export function isReservedUsername(username: string) {
  const name = compact(username);
  if (reserved.has(name) || brands.has(name) || /d[i1][s5]c[o0]rd/.test(name)) return true;

  // Match both "grok-security" and "security_grok2", while leaving e.g. "grok-notes" available.
  const base = name.replace(/\d+$/, "");
  return roles.some(
    (role) =>
      (base.endsWith(role) && brands.has(base.slice(0, -role.length))) ||
      (base.startsWith(role) && brands.has(base.slice(role.length))),
  );
}
