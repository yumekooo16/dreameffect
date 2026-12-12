# Contrats DreamEffect — remplissage automatique

## Règle absolue

Le système **n’écrit jamais** le contrat juridique et **ne modifie jamais** une clause.
Il extrait des données documents + réservation, les fait valider par un admin,
puis superpose **uniquement les variables** sur le PDF avocat officiel.

## Modèles officiels branchés

| Fichier | Usage |
| --- | --- |
| `contracts/templates/contrat-location-golf-8r.pdf` | **Exclusif Golf 8R** (plaque `CAS WB70`) — véhicule / km suppl. déjà imprimés |
| `contracts/templates/contrat-location-dreameffect-v2.pdf` | Autres véhicules |

Le générateur (`src/lib/contracts/generate-pdf.ts`) :

1. choisit le PDF selon le véhicule de la réservation ;
2. écrit locataire / durée / tarifs / caution / kilométrage ;
3. **n’écrit jamais** départ ni retour (date + heure laissées libres) ;
4. **ne réécrit pas** marque, modèle, plaque, couleur ni accessoires sur le modèle Golf 8R ;
5. renseigne lieu + date sur la page signatures ;
6. laisse toutes les pages de clauses juridiques inchangées.

## Pipeline

Réservation → lien dossier client → upload docs → OCR (OpenAI optionnel) →
vérification admin → génération PDF officiel rempli → téléchargement.

## Variables d’environnement

- `OPENAI_API_KEY` (optionnel) : extraction automatique
- `OPENAI_OCR_MODEL` (optionnel, défaut `gpt-4o-mini`) : modèle vision OCR
- Sans clé / quota OpenAI (429) : saisie manuelle des champs dans l’admin (repli soft)
- Mentions légales en-tête : `NEXT_PUBLIC_LEGAL_*` (voir `src/lib/public/legal.ts`)

## Migration SQL

Appliquer `supabase/migrations/20260910230000_reservation_contract_autofill.sql`
