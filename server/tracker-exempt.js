// Mesure d'audience exemptée de consentement (régime CNIL) : <script defer src="https://VOTRE-INSTANCE/script-exempt.js" data-site="exemple.com"></script>
// Aucun cookie, aucun localStorage/sessionStorage, aucun identifiant persistant, aucune empreinte côté navigateur :
// ce script ne lit et n'écrit rien dans le navigateur. Il n'envoie que l'adresse de la page, le DOMAINE d'où vient
// le visiteur, et un horodatage ajouté par le serveur. L'IP sert une seule fois, au serveur, à calculer une empreinte
// anonyme avec un sel aléatoire jeté au changement de jour ; elle n'est jamais stockée.
(function () {
  var s = document.currentScript;
  if (!s) return;
  // Outils de test : le serveur les écarte aussi (user-agent) ; on évite simplement de les compter.
  if (navigator.webdriver) return;
  var site = s.getAttribute("data-site") || location.hostname.replace(/^www\./, "");
  var endpoint = new URL("/api/collect", s.src).href;
  var last;

  function send() {
    if (last === location.pathname) return;
    last = location.pathname;
    var body = JSON.stringify({
      site: site,
      url: location.origin + location.pathname + location.search,
      referrer: document.referrer ? new URL(document.referrer).origin : "",
      measure: "exempt"
    });
    if (!(navigator.sendBeacon && navigator.sendBeacon(endpoint, body))) {
      fetch(endpoint, { method: "POST", body: body, keepalive: true, credentials: "omit" });
    }
  }

  // Applications monopages : une vue par changement d'URL. replaceState n'est pas intercepté (pas de vue en double).
  var push = history.pushState;
  history.pushState = function () { push.apply(this, arguments); send(); };
  addEventListener("popstate", send);

  send();
})();
