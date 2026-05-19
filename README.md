# Popup Workflow Assistant

Extension Chromium Manifest V3 pour automatiser un workflow simple : quand un onglet arme ouvre un onglet enfant parasite, l'extension attend un delai court, ferme l'onglet enfant, puis remet le focus sur l'onglet source.

Le but n'est pas de creer un bot generaliste. L'utilisateur garde le controle : il active l'automatisation, arme l'onglet principal, puis choisit entre la fermeture seule ou le mode `Auto-continuer`.

## Fonctionnement

- L'utilisateur active l'extension depuis le popup.
- Il arme l'onglet courant comme onglet source.
- Quand ce tab ouvre un nouvel onglet ou une nouvelle fenetre, le service worker recoit `tabs.onCreated`.
- Si le nouvel onglet declare `openerTabId` vers l'onglet source, il devient candidat.
- Apres le delai configure, l'extension relit l'URL finale du candidat.
- En mode `smart`, elle ferme les onglets enfants suspects : URL transitoire, domaine different, ou nouvelle fenetre.
- En mode `opener`, elle ferme tout onglet enfant ouvert par l'onglet source.
- Apres fermeture, elle refocus l'onglet source.

Ce choix evite de surveiller tout le navigateur et limite les faux positifs. Un onglet ouvert manuellement ailleurs n'est pas touche.

## Mode Auto-continuer

Le mode `Auto-continuer` automatise aussi le declenchement du lien `Continuer`.

- Le popup injecte un petit script seulement dans l'onglet arme.
- Ce script cherche un lien visible dont le texte contient `Continuer`.
- Il envoie le `href` et les coordonnees du lien au background.
- Le background tente d'abord un clic navigateur via Chrome Debugger Protocol.
- Si aucun onglet ne s'ouvre, il utilise le `href` comme fallback.
- La logique normale attend le delai configure, ferme l'onglet enfant et revient sur l'onglet source.
- Le script recommence apres la pause configuree, jusqu'a `Repetitions max`.

Ce design evite le piege classique du `element.click()` DOM : certains sites ou navigateurs traitent ce clic comme synthetique. Le clic via Debugger est plus proche d'une vraie interaction souris. Il demande en revanche la permission `debugger`, donc Chrome peut afficher un avertissement pendant l'usage local de l'extension.

## Observation du cas Empire Streaming

Sur la page testee, le bouton `Continuer` est un lien externe simple :

```html
<a href="https://ey43.com/4/5943057" target="_blank">Continuer</a>
```

Le cas attendu est donc bien un onglet enfant ouvert par l'onglet source. Le reglage par defaut attend `1000 ms`, puis ferme cet onglet enfant et revient sur la page principale.

## Installation locale

1. Ouvrir `chrome://extensions`.
2. Activer `Developer mode`.
3. Cliquer sur `Load unpacked`.
4. Selectionner ce dossier : `/Users/emi/code/side/extension_pub`.
5. Ouvrir la page cible, cliquer sur l'icone de l'extension, activer l'automatisation puis armer l'onglet courant.
6. Optionnel : activer `Auto-continuer` pour lancer la boucle automatique.
7. Methode recommandee : cliquer sur `Lancer l'execution` une fois arrive sur la page cible. Ce bouton active et arme l'onglet courant, puis declenche immediatement la boucle.

Apres chaque modification de `manifest.json`, il faut recharger l'extension dans `chrome://extensions`.

## Reglages

- `Delai avant fermeture` : temps laisse au popup pour charger avant decision.
- `Pause entre cycles` : temps attendu apres une fermeture avant de relancer `Continuer`.
- `Repetitions max` : limite dure pour eviter une boucle infinie.
- `Smart` : ferme seulement les onglets enfants qui ressemblent a des parasites.
- `Strict workflow` : ferme tous les onglets enfants ouverts par l'onglet source.

## Limites assumees

- Si un site ouvre un onglet avec `rel=noopener` ou via une technique qui masque l'opener, l'extension ne le ferme pas par defaut. C'est volontaire : sans lien d'origine fiable, le risque de fermer un onglet legitime augmente fortement.
- `Auto-continuer` ne traite que les liens visibles nommes `Continuer`. Il s'arrete si le lien disparait.
- L'extension ne contourne pas de CAPTCHA, login, verification d'age ou paiement.
- Le mode `opener` est plus efficace sur les workflows repetitifs, mais plus agressif : il faut l'utiliser seulement sur un onglet explicitement arme.

## Developpement

Les heuristiques pures sont dans `src/rules.js` et peuvent etre testees sans navigateur :

```sh
npm test
```
