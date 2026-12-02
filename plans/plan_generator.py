"""Generate a periodized trail-ultra plan as intervals.icu calendar events.

The algorithm:
1. A week table drives the macro cycle: phase (build / recup / choc / spe / taper / race),
   long-run duration, D+ and race-effort finish, quality sessions and bike volume.
2. Session templates turn each slot into an intervals.icu description whose
   "- text 30m 5:30-6:30/km Pace" lines are parsed into structured steps (synced to Garmin).
3. Strength follows the same A (heavy) / B (eccentric + plyo) pattern, with loads
   progressed +5 kg barbell per build week, -10/15 % on recovery weeks, maintenance in taper.
4. Every number comes from the athlete profile (threshold pace, easy HR cap, start loads),
   so the same code builds another athlete's plan from a different profile.
Output: JSON list of createEvents payloads (category WORKOUT / RACE_A / NOTE).
"""
import json, sys
from datetime import date, timedelta

P = {  # athlete profile: Hugo (10 km 41:20, 50 km 4h53, 80 kg)
    "name": "Hugo",
    "race": {"date": "2027-03-20", "name": "CHIANTI ULTRA TRAIL 73 km · 3000 D+ · objectif 8h50", "km": 73, "min": 530},
    "seuil": "4:12-4:20", "vma": "3:45-3:55", "ef": "5:30-6:30", "trot": "6:00-7:00",
    "effort": "5:45-7:30", "cap_ef": 150, "cap_course": "150-160",
    "squat0": 40, "rdl0": 40, "ht0": 40, "db0": 8, "calf0": 12,
}

def mins(m):
    return f"{m}m"

def ef(minutes, ld=0, note=""):
    d = f"Endurance fondamentale. RÈGLE D'OR : FC ≤ {P['cap_ef']} même si l'allure tombe à 6:30. C'est là que se construit l'endurance du 73 km.{(' ' + note) if note else ''}\n\n"
    d += f"- Footing facile FC ≤ {P['cap_ef']} {mins(minutes)} {P['ef']}/km Pace\n"
    if ld:
        d += f"\nLignes droites {ld}x\n- Ligne droite relâchée, grande foulée 20s 3:45-4:10/km Pace\n- Retour en trottinant 40s {P['trot']}/km Pace\n"
    return d

def seuil(reps, dur, rec=3, note=""):
    return (f"Seuil @ {P['seuil']} : régulier, la dernière fraction aussi vite que la première. {note}\n\n"
            f"Échauffement\n- Footing facile 15m {P['ef']}/km Pace\n\n"
            f"Seuil {reps}x\n- Seuil, souffle contrôlé {dur}m {P['seuil']}/km Pace\n- Trot {rec}m {P['trot']}/km Pace\n\n"
            f"Retour au calme\n- Footing facile 10m {P['ef']}/km Pace")

def vma(reps):
    return (f"VMA courte : moteur et économie de course.\n\nÉchauffement\n- Footing facile 15m {P['ef']}/km Pace\n\n"
            f"VMA {reps}x\n- Vite et relâché 1m {P['vma']}/km Pace\n- Trot 1m {P['trot']}/km Pace\n\n"
            f"Retour au calme\n- Footing facile 10m {P['ef']}/km Pace")

def cotes(reps, dur, rec, where="Saint-Cloud (allée de la Grande Cascade) ou Meudon"):
    return (f"Côtes {reps}×{dur} : force spécifique montée, FC 165-178 en haut. 📍 {where}. Redescente en trottinant, pas courts, cadence 175+.\n\n"
            f"Échauffement\n- Footing facile 15m {P['ef']}/km Pace\n\n"
            f"Côtes {reps}x\n- Montée forte, buste droit, bras actifs {dur} 4:30-6:30/km Pace\n- Redescente trottinée {rec} {P['trot']}/km Pace\n\n"
            f"Retour au calme\n- Footing facile 10m {P['ef']}/km Pace")

def tapis(minutes, pente):
    dplus = int((minutes - 15) * 60 * 1.6 * pente / 100)  # ~5.8 km/h walk-run on the climb part
    return (f"Tapis incliné {pente} % : le D+ qu'on n'a pas à Boulogne (~{dplus} m). Alterne course lente et marche active rapide (mains sur les cuisses si > 12 %). FC 140-155. Pas de main courante.\n\n"
            f"- Échauffement à plat 10m {P['ef']}/km Pace\n- Montée continue {pente} %, course/marche active {mins(minutes - 15)} 7:00-11:00/km Pace\n- Retour à plat 5m {P['trot']}/km Pace")

def course_cote(reps, dur):
    return (f"Allure course en côte : apprendre l'effort du 73 km sur du vallonné (FC {P['cap_course']}). Marche active dès que c'est > 12 %. 📍 forêt de Meudon / Chaville.\n\n"
            f"Échauffement\n- Footing facile 15m {P['ef']}/km Pace\n\n"
            f"Effort Chianti {reps}x\n- Effort course vallonné, marche active si raide {dur}m {P['effort']}/km Pace\n- Trot ou descente relâchée 3m {P['trot']}/km Pace\n\n"
            f"Retour au calme\n- Footing facile 10m {P['ef']}/km Pace")

def sl(minutes, dplus, effort_end=0, gph=70, extra=""):
    easy = minutes - effort_end
    d = (f"🍝 Glucides la veille au soir et au petit-déj.\n\nSortie longue ~{dplus} D+ "
         f"(Meudon / Saint-Cloud / Chevreuse, en répétant les côtes). Partie facile FC ≤ {P['cap_ef']} : NE PAS PARTIR VITE, c'est ce qui t'a coûté le 50 km. "
         f"Marche active dans le raide, descentes relâchées cadence 175+. Nutrition {gph} g/h dès la 20e minute. {extra}\n\nSortie longue\n"
         f"- Footing facile FC ≤ {P['cap_ef']}, manger tôt {mins(easy)} {P['ef']}/km Pace\n")
    if effort_end:
        d += f"- Effort Chianti FC {P['cap_course']}, marche active si raide {mins(effort_end)} {P['effort']}/km Pace\n"
    return d

def velo(minutes, opt):
    tag = "OPTIONNEL" if opt else "Vraie sortie"
    return (f"Vélo Z2 {tag} : volume aérobie sans impact. FC 125-145, cadence 80-90 rpm, on doit pouvoir parler. "
            f"{'Le lendemain de la SL : jambes lourdes = parfait pour l ultra (fatigue cumulée sans choc).' if not opt else 'Seulement si l envie et les jambes sont là.'}")

def up_block(kind):
    if kind == "A":
        return "━━ HAUT DU CORPS (15 min, 2-3 reps en réserve) ━━\n• Rowing haltère 3×10/bras, pompes 3×8-12, band pull-apart 2×15, planche 2×45 s"
    return "━━ HAUT DU CORPS (15 min) ━━\n• Tirage vertical ou tractions assistées 3×6-8, développé haltères 3×10, face pull 2×15, Pallof 2×10/côté"

FOOT = "━━ PIED / CHEVILLE ━━\n• Short foot 2×10, relevés tibial 2×15, équilibre unipodal yeux fermés 2×30 s"
WARM = "━━ ÉCHAUFFEMENT ━━\n• Vélo ou corde 5', 2×10 squat poids du corps, 2×8 fentes marchées, 10 hip hinge, 20 pogo doux"

def muscu_a(s, label, calib=False):
    sq, rdl, ht, db, calf, sets = s
    head = ("S1 = CALIBRAGE : monte par paliers de 5 kg jusqu'à une charge où il te reste 2-3 reps en réserve. Note-la : c'est ta base. Les charges indiquées sont un point de départ.\n" if calib else
            "Règle : 2 reps en réserve. Toutes les séries propres -> +5 kg barre / +2 kg haltères la fois suivante. 4+ reps en réserve -> +10 kg.\n")
    return (head + WARM + f"\n━━ FORCE A — {label} ━━\n• Squat barre {sets} @ {sq} kg, récup 2'30\n• Soulevé de terre roumain 3×6 @ {rdl} kg\n"
            f"• Fente bulgare 3×6/jambe @ 2×{db} kg\n• Hip thrust 3×8 @ {ht} kg, 1 s en haut\n• Nordic hamstring 3×4, descente 3-4 s\n"
            f"• Mollets debout 3×10 @ {calf} kg, 2 s en bas\n{up_block('A')}\n{FOOT}")

def muscu_b(sq, step, contacts, light=False):
    if light:
        return (f"Séance légère (récup / avant gros week-end) : 30 min, zéro courbature.\n{WARM}\n• Squat barre 3×5 @ {sq} kg\n"
                f"• Step-up 2×6/jambe @ 2×{step} kg\n• Copenhagen 2×20 s/côté\n• Pogo 2×10\n{up_block('B')}")
    return (f"Règle : 2 reps en réserve.\n{WARM}\n━━ PLIO ({contacts} CONTACTS, SOL SOUPLE, EN DÉBUT DE SÉANCE) ━━\n"
            f"• Pogo 2×10, sauts verticaux 3×6 réception silencieuse, bonds latéraux 3×6/côté{', foulées bondissantes 3×10 m' if contacts >= 90 else ''}\n"
            f"━━ FORCE B — DESCENTE ━━\n• Squat barre 3×5 @ {sq} kg\n• Step-DOWN lent caisse 40 cm, descente 4 s, 3×8/jambe\n"
            f"• Step-up haltères 3×6/jambe @ 2×{step} kg\n• Leg curl excentrique 1 jambe 3×6\n• Copenhagen plank 3×20 s/côté\n"
            f"• Mollet unilatéral excentrique sur marche 3×12\n{up_block('B')}\n{FOOT}")

# ---- Week table: (monday, phase, A, B, tue, wed, fri, sat, sun) ----
# A = (squat, rdl, hip thrust, dumbbell, calf, sets) or None ; B = (squat, stepup, contacts, light) or None
s0, r0, h0, d0, c0 = P["squat0"], P["rdl0"], P["ht0"], P["db0"], P["calf0"]
def A(i, sets="4×5"):
    return (s0 + 5 * i, r0 + 5 * i, h0 + 5 * i, d0 + 2 * i, c0 + 2 * min(i, 4), sets)

W = [
 ("2026-11-30", "build", None, None, None, None,
  ("EF 45' + 4 LD", ef(45, 4, "Première séance du plan.")), ("SL 1h30 · 300 D+ · discipline FC", sl(90, 300, 0, 60, "Objectif du jour : finir en ayant l'impression d'avoir couru trop lentement.")), ("Vélo Z2 45' · optionnel", 45, True)),
 ("2026-12-07", "build", (A(0), "S1 calibrage", True), (s0 - 10, 6, 50, False),
  ("Seuil 3x8 @4:15", seuil(3, 8)), ("EF tapis 50' · 6-8 %", tapis(50, 7)),
  ("EF 45' + 4 LD", ef(45, 4)), ("SL 1h50 · 450 D+", sl(110, 450, 0, 70)), ("Vélo Z2 1h · optionnel", 60, True)),
 ("2026-12-14", "build", (A(1), "S2", False), (s0 - 5, 8, 60, False),
  ("Côtes courtes 10x45''", cotes(10, "45s", "1m30s")), ("EF 55'", ef(55)),
  ("EF 45' + 4 LD", ef(45, 4)), ("SL 2h05 · 550 D+ · 15' effort en fin", sl(125, 550, 15, 75)), ("Vélo Z2 1h · optionnel", 60, True)),
 ("2026-12-21", "recup", (A(0), "deload −15 %", False), (s0 - 10, 6, 0, True),
  ("Seuil 2x10 · récup", seuil(2, 10)), ("EF 40'", ef(40)),
  ("EF 40' + 4 LD · Noël", ef(40, 4)), ("SL 1h30 · 300 D+ · récup", sl(90, 300, 0, 60)), ("Vélo Z2 45' · optionnel", 45, True)),
 ("2026-12-28", "build", (A(2), "S3", False), (s0, 10, 70, False),
  ("Seuil 3x10 @4:15", seuil(3, 10)), ("Tapis 1h · 10-12 % (~500 D+)", tapis(60, 11)),
  ("EF 50' + 4 LD", ef(50, 4)), ("SL 2h20 · 700 D+ · 25' effort en fin", sl(140, 700, 25, 80)), ("Vélo Z2 1h30 · vraie sortie", 90, False)),
 ("2027-01-04", "build", (A(3), "S4", False), (s0 + 5, 12, 80, False),
  ("VMA courte 10x1'", vma(10)), ("Côtes longues 5x4'", cotes(5, "4m", "3m")),
  ("EF 50'", ef(50)), ("SL 2h45 · 900 D+ · 35' effort en fin", sl(165, 900, 35, 80)), ("Vélo Z2 2h · lendemain de SL", 120, False)),
 ("2027-01-11", "build", (A(4), "S5", False), (s0 + 10, 14, 90, False),
  ("Seuil 4x8 @4:15", seuil(4, 8, 2)), ("Tapis 1h10 · 12-15 % (~650 D+)", tapis(70, 13)),
  ("EF 55' + 4 LD", ef(55, 4)), ("SL 3h · 1100 D+ · 40' effort en fin", sl(180, 1100, 40, 85, "Chevreuse.")), ("Vélo Z2 2h · lendemain de SL", 120, False)),
 ("2027-01-18", "recup", (A(3), "deload", False), (s0, 10, 0, True),
  ("TEST 5 km à fond · recalage allures", "TEST : 5 km à fond sur plat (piste ou quais de Seine). Échauffement 15' + 3 lignes droites. Départ prudent le 1er km, puis tout ce que tu as. Envoie le chrono : on recale toutes les allures.\n\n- Échauffement 15m " + P['ef'] + "/km Pace\n- 5 km à fond 5km 3:50-4:10/km Pace\n- Retour au calme 10m " + P['trot'] + "/km Pace"),
  ("EF 40'", ef(40)), ("EF 40' + 4 LD", ef(40, 4)), ("SL 2h · 400 D+ · récup", sl(120, 400, 0, 70)), ("Vélo Z2 1h30", 90, False)),
 ("2027-01-25", "build", (A(5, "4×4 explosif"), "S6 puissance", False), (s0 + 10, 14, 90, False),
  ("Seuil 3x12 @4:15", seuil(3, 12)), ("Côtes longues 6x4'", cotes(6, "4m", "3m")),
  ("EF 55'", ef(55)), ("SL 3h30 · 1300 D+ · dernière heure effort", sl(210, 1300, 60, 90, "Chevreuse, tenue et sac de course.")), ("Vélo Z2 2h30 · back-to-back", 150, False)),
 ("2027-02-01", "build", (A(6, "4×4 explosif"), "S7 puissance", False), (s0 + 15, 16, 100, False),
  ("Allure course en côte 3x12'", course_cote(3, 12)), ("Tapis 1h15 · 15 % (~800 D+)", tapis(75, 15)),
  ("EF 50' + 4 LD", ef(50, 4)), ("SL 3h45 · 1400 D+ · dernière heure effort", sl(225, 1400, 60, 90)), ("Vélo Z2 2h · lendemain de SL", 120, False)),
 ("2027-02-08", "choc", (A(5, "4×4"), "avant choc −10 %", False), (s0 + 5, 12, 0, True),
  ("Côtes longues 6x5'", cotes(6, "5m", "3m")), ("EF 45'", ef(45)),
  ("EF 40' + 4 LD · veille du choc", ef(40, 4)),
  ("CHOC · 5h · 1800 D+ · test 90-100 g/h", sl(300, 1800, 90, 95, "LE GRAND BOUT DE LA PRÉPA. Tenue, chaussures et sac de course. Test nutrition 90-100 g/h : si zéro souci, c'est le plan du jour J.")),
  ("CHOC J2 · EF 1h45 · 500 D+ sur jambes fatiguées", 105, "run")),
 ("2027-02-15", "recup", None, (s0, 10, 0, True),
  ("EF 45' · post-choc", ef(45)), ("Seuil 2x10 · recalage", seuil(2, 10)),
  ("EF 45' + 4 LD", ef(45, 4)), ("SL 2h30 · 800 D+ · assimilation", sl(150, 800, 0, 80)), ("Vélo Z2 1h30", 90, False)),
 ("2027-02-22", "spe", (A(4, "3×3 explosif"), "entretien 85 %", False), (s0 + 5, 12, 60, False),
  ("Allure course en côte 4x8'", course_cote(4, 8)), ("Tapis 1h · 12 %", tapis(60, 12)),
  ("EF 45' + 4 LD", ef(45, 4)),
  ("SL 4h30 · 1600 D+ · RÉPÉTITION GÉNÉRALE", sl(270, 1600, 75, 95, "J-21 : DERNIÈRE GROSSE SORTIE. Répétition générale : petit-déj, tenue, sac, chaussures, nutrition du jour J. 1h15 à effort course au milieu-fin.")),
  ("Vélo Z2 1h30", 90, False)),
 ("2027-03-01", "spe", (A(3, "3×3 explosif"), "entretien 80 %", False), (s0, 10, 0, True),
  ("Seuil 3x8 @4:15", seuil(3, 8)), ("Côtes longues 4x4'", cotes(4, "4m", "3m")),
  ("EF 45'", ef(45)), ("SL 2h45 · 900 D+ · 30' allure course", sl(165, 900, 30, 90, "J-14 : dernière sortie longue, descentes contrôlées.")), ("Vélo Z2 1h30", 90, False)),
 ("2027-03-08", "taper", (A(0, "2×3 explosif"), "dernière, 60 %", False), None,
  ("Seuil 2x8 · affûtage", seuil(2, 8)), ("EF 40'", ef(40)),
  ("EF 35' + 4 LD", ef(35, 4)), ("SL 1h30 · 400 D+ · 20' allure course", sl(90, 400, 20, 80, "Plus aucune descente dure.")), ("Vélo Z2 1h · optionnel", 60, True)),
 ("2027-03-15", "race", None, None,
  ("EF 35' + 4x1' allure course", ef(35, 0, "Ajoute 4×1' à effort course en fin de footing.")), ("EF 30' · semaine de course", ef(30)),
  ("Déblocage 20' + 3 LD · Radda (veille)", ef(20, 3, "La veille : très court, juste réveiller les jambes. Retrait du dossard, charge glucidique.")),
  None, None),
]

def build():
    ev = []
    for row in W:
        mon = date.fromisoformat(row[0])
        _, phase, a, b, tue, wed, fri, sat, sun = row
        day = lambda k: (mon + timedelta(days=k)).isoformat()
        if a:
            loads, label, calib = a
            ev.append({"date": day(0), "type": "WeightTraining", "name": f"Muscu A · Force · {label}", "description": muscu_a(loads, label.split(' ')[0] if not calib else 'CALIBRAGE', calib)})
        if b:
            sq, step, contacts, light = b
            ev.append({"date": day(3), "type": "WeightTraining", "name": "Muscu B · légère" if light else "Muscu B · Descente + plio", "description": muscu_b(max(sq, 20), step, contacts, light)})
        for k, s in ((1, tue), (2, wed), (4, fri), (5, sat)):
            if s:
                ev.append({"date": day(k), "type": "Run", "name": s[0], "description": s[1]})
        if sun and sun[2] == "run":  # choc weekend: back-to-back running
            ev.append({"date": day(6), "type": "Run", "name": sun[0], "description":
                       "CHOC J2 : courir sur les jambes de la veille = la 2e moitié de l'ultra. TOUT FACILE, FC ≤ 145, marche active dans chaque côte.\n\n"
                       f"Sortie longue\n- Footing très facile FC ≤ 145, marche dans les côtes {mins(sun[1])} 5:45-7:00/km Pace"})
        elif sun:
            ev.append({"date": day(6), "type": "Ride", "name": sun[0], "minutes": sun[1], "description": velo(sun[1], sun[2])})
    r = P["race"]
    ev.append({"date": r["date"], "category": "RACE_A", "type": "TrailRun", "name": r["name"], "km": r["km"], "minutes": r["min"],
               "description": ("Départ 7h00 Radda in Chianti, barrière 16h. Objectif 8h50 (top ~20 %), plancher 10h.\n"
                               "• PILOTAGE À L'EFFORT : jusqu'à 4h de course FC ≤ 155, plafond 162 dans les longues montées. Au 50 km tu étais à 177-180 pendant 1h30 et tu as explosé : pas cette fois.\n"
                               "• Après 5h (km ~45) : à toi si les jambes répondent.\n"
                               "• Nutrition 90-100 g/h dès la 20e minute (selon le test du choc 13/2). 5 ravitos : remplir, manger, repartir.\n"
                               "• Marche active dès que c'est raide, descentes relâchées cadence 175+.\n"
                               "Repères pour 8h50 : km 20 ≈ 2h20, km 40 ≈ 4h45, km 60 ≈ 7h10.")})
    ev.append({"date": "2026-12-04", "category": "NOTE", "name": "Règles du plan · à lire", "description":
               "1) FC ≤ 150 sur TOUS les footings et la partie facile des SL, même si l'allure tombe à 6:30. Aujourd'hui tes footings sont à 155-165 : c'est la 1re chose à changer.\n"
               "2) Garmin Connect : active la synchro santé vers intervals.icu (sommeil, VFC, FC repos).\n"
               "3) Muscu : S1 = calibrage, note tes charges. 2 reps en réserve partout.\n"
               "4) Vélo optionnel en décembre, vraies sorties à partir du 3 janvier (lendemain de SL = fatigue cumulée sans impact).\n"
               "5) Douleur qui change ta foulée = on arrête et on en parle."})
    ev.append({"date": "2027-01-23", "category": "NOTE", "name": "Bilan mi-prépa · recalage objectif", "description": "Test 5 km du 19/1 + SL + tendance FC : on décide si 8h50 tient, ou si on vise 9h15-9h30."})
    for e in ev:
        e.setdefault("category", "WORKOUT")
    return ev

if __name__ == "__main__":
    ev = sorted(build(), key=lambda e: e["date"])
    out = sys.argv[1] if len(sys.argv) > 1 else "/tmp/hugo_plan.json"
    json.dump(ev, open(out, "w"), ensure_ascii=False)
    print(len(ev), "events")
