"""Extra backgrounds, props and effects for scene_kit (registered into it, see register()).

Everything is plain SVG (gradients, paths, transforms, opacity) so cairosvg / rsvg draw it exactly: no filters.
Props are drawn with their origin at the base-centre and extend upward (negative y), like the built-in ones.
"""
from __future__ import annotations

import math

K = None  # the scene_kit module, set by register()


def f(v):
    return K.f(v)


def _g(p, body):
    return f'<g transform="translate({f(p["x"])},{f(p["y"])}) scale({f(p.get("scale", 1))})">{body}</g>'


def _shadow(rx=120):
    return f'<ellipse cx="0" cy="4" rx="{rx}" ry="11" fill="#000" opacity="0.2"/>'


# ------------------------------------------------------------------ props
def pr_table(p, t):
    c = p.get("color", "#8a5a34")
    return _g(p, _shadow(170) + f'<rect x="-126" y="-104" width="22" height="104" rx="4" fill="{K.shade(c, -0.2)}"/><rect x="104" y="-104" width="22" height="104" rx="4" fill="{K.shade(c, -0.2)}"/>'
              f'<rect x="-152" y="-132" width="304" height="30" rx="8" fill="{c}"/><rect x="-152" y="-110" width="304" height="8" rx="4" fill="{K.shade(c, -0.2)}"/>')


def pr_chair(p, t):
    c = p.get("color", "#a0683a")
    return _g(p, _shadow(70) + f'<rect x="-46" y="-86" width="14" height="86" rx="4" fill="{K.shade(c, -0.25)}"/><rect x="32" y="-86" width="14" height="86" rx="4" fill="{K.shade(c, -0.25)}"/>'
              f'<rect x="-50" y="-100" width="100" height="22" rx="8" fill="{c}"/><rect x="-46" y="-190" width="14" height="94" rx="4" fill="{K.shade(c, -0.1)}"/><rect x="-46" y="-196" width="96" height="60" rx="10" fill="{c}"/>')


def pr_sofa(p, t):
    c = p.get("color", "#6a5acd")
    return _g(p, _shadow(190) + f'<rect x="-170" y="-150" width="340" height="110" rx="26" fill="{K.shade(c, -0.15)}"/><rect x="-150" y="-100" width="300" height="62" rx="16" fill="{c}"/>'
              f'<rect x="-190" y="-120" width="50" height="86" rx="20" fill="{K.shade(c, -0.08)}"/><rect x="140" y="-120" width="50" height="86" rx="20" fill="{K.shade(c, -0.08)}"/>'
              f'<line x1="0" y1="-98" x2="0" y2="-40" stroke="{K.shade(c, -0.2)}" stroke-width="3"/><rect x="-150" y="-44" width="14" height="44" fill="#3a2a1a"/><rect x="136" y="-44" width="14" height="44" fill="#3a2a1a"/>')


def pr_laptop(p, t):
    rows = ""
    for i in range(7):
        n = K.clamp((t * 0.9 - i * 0.55) / 0.55)
        w = (60 + K.rnd(51, i) * 90) * n
        rows += f'<rect x="{-96 + (i % 3) * 14}" y="{-170 + i * 15}" width="{f(w)}" height="7" rx="3" fill="{["#7ee787", "#79c0ff", "#ffa657", "#d2a8ff"][i % 4]}"/>'
    return _g(p, _shadow(110) + '<path d="M-110 -12 L110 -12 L124 0 L-124 0Z" fill="#8c93a0"/><rect x="-112" y="-190" width="224" height="180" rx="10" fill="#2a2f3a"/>'
              f'<rect x="-102" y="-182" width="204" height="162" rx="5" fill="#0d1117"/>{rows}<circle cx="0" cy="-8" r="3" fill="#aab"/>')


def pr_phone(p, t):
    pulse = 0.6 + 0.4 * math.sin(t * 3)
    return _g(p, _shadow(40) + '<rect x="-34" y="-150" width="68" height="146" rx="12" fill="#14161c"/><rect x="-29" y="-143" width="58" height="126" rx="6" fill="#2b6cb0"/>'
              f'<rect x="-22" y="-128" width="44" height="14" rx="5" fill="#fff" opacity="{f(0.85 * pulse)}"/><rect x="-22" y="-106" width="34" height="10" rx="5" fill="#fff" opacity="0.6"/><rect x="-22" y="-88" width="40" height="10" rx="5" fill="#fff" opacity="0.4"/>'
              '<circle cx="0" cy="-10" r="3" fill="#555"/>')


def pr_bulb(p, t):
    on = p.get("on", True)
    if isinstance(on, (int, float)):
        on = on > 0.5
    fl = (0.9 + 0.1 * math.sin(t * 17) * math.sin(t * 5.3)) if p.get("flicker") else 1.0
    k = (1.0 if on else 0.0) * fl
    return _g(p, f'<circle cx="0" cy="-120" r="{f(220 * k + 1)}" fill="url(#lampG)" opacity="{f(0.8 * k)}"/>'
              f'<rect x="-16" y="-70" width="32" height="30" rx="5" fill="#8c8c96"/><rect x="-12" y="-44" width="24" height="8" fill="#6c6c76"/>'
              f'<path d="M-16 -70 Q-52 -110 -40 -150 Q-26 -186 0 -186 Q26 -186 40 -150 Q52 -110 16 -70Z" fill="{"#fff1a8" if k > 0.4 else "#cfd8e0"}" opacity="{f(0.55 + 0.4 * k)}"/>'
              f'<path d="M-8 -70 L-8 -110 Q0 -130 8 -110 L8 -70" fill="none" stroke="{"#ffb11a" if k > 0.4 else "#8c8c96"}" stroke-width="3"/>')


def pr_plant(p, t):
    c = p.get("color", "#2f8f4e")
    leaves = ""
    for i in range(7):
        a = -60 + i * 20 + math.sin(t * 1.6 + i) * 3
        leaves += f'<g transform="translate(0,-70) rotate({f(a)})"><ellipse cx="0" cy="-62" rx="20" ry="64" fill="{K.shade(c, -0.12 * (i % 3))}"/></g>'
    return _g(p, _shadow(60) + leaves + '<path d="M-44 -76 L44 -76 L34 0 L-34 0Z" fill="#b5653a"/><rect x="-48" y="-84" width="96" height="14" rx="5" fill="#c8764a"/>')


def pr_tv(p, t):
    bars = "".join(f'<rect x="{-100 + i * 28.5}" y="-176" width="28.5" height="{f(70 + 40 * (0.5 + 0.5 * math.sin(t * 3 + i)))}" fill="{c}"/>' for i, c in enumerate(["#ff5a5a", "#ffb11a", "#f4e04d", "#4cd964", "#4cc3ff", "#7a5cff", "#ff6bd6"]))
    return _g(p, _shadow(110) + '<rect x="-14" y="-28" width="28" height="26" fill="#2a2a32"/><rect x="-60" y="-8" width="120" height="8" rx="4" fill="#2a2a32"/><rect x="-118" y="-206" width="236" height="180" rx="10" fill="#1a1c24"/>'
              f'<rect x="-106" y="-194" width="212" height="156" rx="4" fill="#0d1117"/><g opacity="0.9">{bars}</g>')


def pr_clock(p, t):
    hh, mm = 10, 10
    try:
        hh, mm = [int(v) for v in str(p.get("time", "10:10")).split(":")[:2]]
    except ValueError:
        pass
    mins = mm + (t * 12 if p.get("spin") else 0)
    ha, ma = ((hh % 12) + mins / 60) * 30, mins * 6
    ticks = "".join(f'<line x1="0" y1="-66" x2="0" y2="{-72 if i % 3 else -78}" stroke="#222" stroke-width="{3 if i % 3 else 5}" transform="rotate({i * 30})"/>' for i in range(12))
    return _g(p, '<circle cx="0" cy="-90" r="96" fill="#d8b778"/><circle cx="0" cy="-90" r="84" fill="#fffaf0"/>' + f'<g transform="translate(0,-90)">{ticks}'
              f'<line x1="0" y1="6" x2="0" y2="-44" stroke="#222" stroke-width="7" stroke-linecap="round" transform="rotate({f(ha)})"/>'
              f'<line x1="0" y1="8" x2="0" y2="-66" stroke="#222" stroke-width="4" stroke-linecap="round" transform="rotate({f(ma)})"/><circle r="6" fill="#c0392b"/></g>')


def pr_cup(p, t):
    c = p.get("color", "#e9edf2")
    steam = "".join(f'<path d="M{-18 + i * 18} -70 Q{-26 + i * 18 + math.sin(t * 2 + i) * 8} -96 {-18 + i * 18} -120" fill="none" stroke="#fff" stroke-width="5" stroke-linecap="round" opacity="{f(0.35 + 0.25 * math.sin(t * 2.4 + i))}"/>' for i in range(3))
    return _g(p, _shadow(50) + f'<path d="M-36 -64 L36 -64 L30 0 L-30 0Z" fill="{c}"/><ellipse cx="0" cy="-64" rx="36" ry="9" fill="#6b3f22"/><path d="M34 -52 Q64 -52 60 -26 Q56 -10 30 -12" fill="none" stroke="{c}" stroke-width="9"/>{steam}')


def pr_car(p, t):
    c = p.get("color", "#d33a3a")
    wheel = lambda x: (f'<g transform="translate({x},-26)"><circle r="30" fill="#1b1b1f"/><circle r="16" fill="#cfd3da"/><g transform="rotate({f(t * 360 * float(p.get("speed", 1)))})">'
                       + "".join(f'<rect x="-2.5" y="-15" width="5" height="30" fill="#8c93a0" transform="rotate({a})"/>' for a in (0, 60, 120)) + '</g></g>')
    return _g(p, _shadow(190) + f'<path d="M-170 -34 L-170 -84 Q-168 -100 -140 -102 L-90 -106 L-54 -150 Q-48 -158 -36 -158 L70 -158 Q82 -158 90 -148 L124 -104 L150 -98 Q172 -94 172 -70 L172 -34Z" fill="{c}"/>'
              f'<path d="M-76 -106 L-46 -142 L-34 -146 L-34 -106Z" fill="#bfe6ff"/><path d="M-20 -106 L-20 -146 L64 -146 Q72 -146 78 -138 L102 -106Z" fill="#bfe6ff"/>'
              f'<rect x="-170" y="-60" width="342" height="6" fill="{K.shade(c, -0.25)}"/><rect x="150" y="-84" width="22" height="14" rx="4" fill="#ffe27a"/>{wheel(-102)}{wheel(104)}')


def pr_rocket(p, t):
    fl = 0.8 + 0.2 * math.sin(t * 26)
    sway = math.sin(t * 40) * 2
    return _g(p, f'<g transform="translate({f(sway)},0)"><path d="M-26 -10 Q0 {f(-10 + 90 * fl)} 26 -10Z" fill="#ff6a1a"/><path d="M-14 -10 Q0 {f(-10 + 58 * fl)} 14 -10Z" fill="#ffd34d"/>'
              '<path d="M-44 -30 L-44 -120 Q-44 -250 0 -300 Q44 -250 44 -120 L44 -30Z" fill="#eef1f6"/><path d="M-44 -190 Q0 -170 44 -190 L44 -150 L-44 -150Z" fill="#d33a3a"/>'
              '<path d="M-44 -30 L-80 6 L-80 -70 L-44 -100Z" fill="#d33a3a"/><path d="M44 -30 L80 6 L80 -70 L44 -100Z" fill="#d33a3a"/>'
              '<circle cx="0" cy="-214" r="22" fill="#2a6fdb" stroke="#9aa6b8" stroke-width="6"/><circle cx="-7" cy="-221" r="6" fill="#fff" opacity="0.6"/></g>')


def pr_campfire(p, t):
    fl = ""
    for i, (col, k) in enumerate((("#ff6a1a", 1.0), ("#ffb11a", 0.72), ("#fff1a8", 0.42))):
        sway = math.sin(t * 11 + i * 1.9) * 7
        hh = (92 + 12 * math.sin(t * 8 + i)) * k
        fl += f'<path d="M{-34 * k} -14 Q{-26 * k + sway} {-hh * 0.55} {sway} {-hh} Q{26 * k + sway} {-hh * 0.55} {34 * k} -14Z" fill="{col}"/>'
    sparks = "".join(f'<circle cx="{f(math.sin(t * 2 + i * 2.3) * 40)}" cy="{f(-60 - ((t * 60 + i * 37) % 160))}" r="2.6" fill="#ffd34d" opacity="{f(1 - ((t * 60 + i * 37) % 160) / 160)}"/>' for i in range(7))
    return _g(p, f'<circle cx="0" cy="-70" r="{f(250 + 22 * math.sin(t * 11))}" fill="url(#lampG)" opacity="0.75"/>' + _shadow(80)
              + '<rect x="-70" y="-26" width="140" height="22" rx="10" fill="#5a3a1f" transform="rotate(-10 0 -15)"/><rect x="-70" y="-26" width="140" height="22" rx="10" fill="#6b4423" transform="rotate(10 0 -15)"/>' + fl + sparks)


def pr_tent(p, t):
    c = p.get("color", "#e07a2f")
    return _g(p, _shadow(190) + f'<path d="M-180 0 L0 -230 L180 0Z" fill="{c}"/><path d="M0 -230 L180 0 L40 0Z" fill="{K.shade(c, -0.15)}"/><path d="M-50 0 L0 -130 L50 0Z" fill="#2b1d12"/>'
              f'<line x1="0" y1="-230" x2="0" y2="-260" stroke="#4a3320" stroke-width="5"/><path d="M0 -260 L36 -250 L0 -240Z" fill="#d33a3a"/>')


def pr_signpost(p, t):
    c = p.get("color", "#c58b4e")
    return _g(p, _shadow(40) + '<rect x="-7" y="-230" width="14" height="230" rx="4" fill="#6b4423"/>'
              f'<path d="M-90 -218 L70 -218 L100 -194 L70 -170 L-90 -170Z" fill="{c}"/><path d="M90 -158 L-70 -158 L-100 -134 L-70 -110 L90 -110Z" fill="{K.shade(c, -0.1)}"/>'
              '<rect x="-70" y="-200" width="100" height="6" rx="3" fill="#6b4423" opacity="0.5"/><rect x="-50" y="-140" width="90" height="6" rx="3" fill="#6b4423" opacity="0.5"/>')


def pr_trophy(p, t):
    sh = (t * 0.5) % 1.0
    return _g(p, _shadow(70) + '<rect x="-48" y="-30" width="96" height="30" rx="6" fill="#6b4423"/><rect x="-14" y="-70" width="28" height="42" fill="#d4a017"/>'
              '<path d="M-60 -190 L60 -190 Q60 -100 0 -76 Q-60 -100 -60 -190Z" fill="#f2c230"/><path d="M-60 -170 Q-96 -170 -88 -138 Q-80 -118 -50 -118" fill="none" stroke="#d4a017" stroke-width="10"/>'
              '<path d="M60 -170 Q96 -170 88 -138 Q80 -118 50 -118" fill="none" stroke="#d4a017" stroke-width="10"/>'
              f'<path d="M-36 -180 Q-36 -118 -10 -96" fill="none" stroke="#fff" stroke-width="8" opacity="0.5"/><g transform="translate({f(-40 + sh * 90)},{f(-170 + sh * 40)})" opacity="{f(math.sin(sh * math.pi))}" fill="#fff"><polygon points="0,-12 3,-3 12,0 3,3 0,12 -3,3 -12,0 -3,-3"/></g>')


def pr_balloon(p, t):
    c = p.get("color", "#e5484d")
    sw = math.sin(t * 1.5 + p.get("x", 0) * 0.01) * 10
    fl = float(p.get("float", 12)) * math.sin(t * 1.8)
    return _g(p, f'<g transform="translate({f(sw)},{f(fl)})"><path d="M0 -40 Q{f(-sw * 0.5)} -20 0 0" fill="none" stroke="#999" stroke-width="2.5" transform="translate(0,0)"/>'
              f'<ellipse cx="0" cy="-130" rx="54" ry="68" fill="{c}"/><path d="M-8 -64 L8 -64 L0 -54Z" fill="{K.shade(c, -0.2)}"/><ellipse cx="-18" cy="-154" rx="11" ry="20" fill="#fff" opacity="0.35" transform="rotate(20 -18 -154)"/></g>')


def pr_gift(p, t):
    c = p.get("color", "#d33a8a")
    return _g(p, _shadow(70) + f'<rect x="-60" y="-84" width="120" height="84" rx="6" fill="{c}"/><rect x="-66" y="-108" width="132" height="30" rx="6" fill="{K.shade(c, 0.12)}"/>'
              '<rect x="-9" y="-108" width="18" height="108" fill="#f2c230"/><path d="M0 -108 Q-44 -150 -30 -118Z M0 -108 Q44 -150 30 -118Z" fill="#f2c230" stroke="#d4a017" stroke-width="3"/>')


def pr_coins(p, t):
    n = int(round(K.track_value(p.get("track"), "count", t, p.get("count", 5))))
    s = _shadow(60)
    for i in range(max(0, min(n, 30))):
        y = -i * 12
        s += f'<ellipse cx="{(i % 2) * 4}" cy="{y}" rx="52" ry="14" fill="#d4a017"/><rect x="{-52 + (i % 2) * 4}" y="{y - 8}" width="104" height="8" fill="#f2c230"/><ellipse cx="{(i % 2) * 4}" cy="{y - 8}" rx="52" ry="14" fill="#ffd54a"/>'
    return _g(p, s)


def pr_gear(p, t):
    c = p.get("color", "#8c93a0")
    n, r, ri = 10, 80, 62
    pts = []
    for i in range(n * 4):
        a = math.pi * 2 * i / (n * 4)
        rr = r if (i % 4) in (1, 2) else ri
        pts.append(f"{f(math.cos(a) * rr)},{f(math.sin(a) * rr)}")
    spin = t * float(p.get("spin", 40)) * (-1 if p.get("reverse") else 1)
    return _g(p, f'<g transform="translate(0,-90) rotate({f(spin)})"><polygon points="{" ".join(pts)}" fill="{c}"/><circle r="40" fill="{K.shade(c, -0.18)}"/><circle r="16" fill="#2a2f3a"/></g>')


def pr_arrow(p, t):
    c = p.get("color", "#ffd34d")
    d = {"right": 0, "down": 90, "left": 180, "up": 270}.get(str(p.get("dir", "right")), 0)
    b = math.sin(t * 5) * 16
    return _g(p, f'<g transform="translate(0,-60) rotate({d}) translate({f(b)},0)"><path d="M-70 -26 L20 -26 L20 -56 L80 0 L20 56 L20 26 L-70 26Z" fill="{c}" stroke="{K.shade(c, -0.3)}" stroke-width="5" stroke-linejoin="round"/></g>')


def pr_heart(p, t):
    c = p.get("color", "#ff4d6d")
    k = 1 + 0.1 * math.sin(t * 6) ** 2
    return _g(p, f'<g transform="translate(0,-70) scale({f(k)})"><path d="M0 50 C-90 -8 -60 -64 -28 -64 C-10 -64 0 -50 0 -40 C0 -50 10 -64 28 -64 C60 -64 90 -8 0 50Z" fill="{c}"/><ellipse cx="-30" cy="-30" rx="10" ry="16" fill="#fff" opacity="0.35" transform="rotate(30 -30 -30)"/></g>')


def pr_star(p, t):
    c = p.get("color", "#ffd34d")
    pts = []
    for i in range(10):
        a = -math.pi / 2 + i * math.pi / 5
        rr = 70 if i % 2 == 0 else 30
        pts.append(f"{f(math.cos(a) * rr)},{f(math.sin(a) * rr)}")
    return _g(p, f'<g transform="translate(0,-80) rotate({f(math.sin(t * 2) * 12 + t * float(p.get("spin", 0)))}) scale({f(1 + 0.06 * math.sin(t * 5))})"><polygon points="{" ".join(pts)}" fill="{c}" stroke="{K.shade(c, -0.25)}" stroke-width="5" stroke-linejoin="round"/></g>')


def pr_board(p, t):
    green = p.get("variant", "white") == "green"
    bg, ink = ("#2f5d4a", "#f4f4ee") if green else ("#f7f8fa", "#2b5cb8")
    prog = K.clamp(K.track_value(p.get("track"), "progress", t, p.get("progress", 1.0)))
    s = ""
    if p.get("chart", True):
        for i, hv in enumerate((60, 100, 80, 140, 120)):
            hh = hv * K.smooth(K.clamp(prog * 5 - i * 0.7))
            s += f'<rect x="{-150 + i * 50}" y="{-100 - hh}" width="34" height="{f(hh)}" fill="{["#e4572e", "#f2c230", "#3aa655", "#2a6fdb", "#8a4fd3"][i]}"/>'
        s += f'<path d="M-170 -100 L170 -100" stroke="{ink}" stroke-width="4"/>'
    for i in range(3):
        w = 120 * K.smooth(K.clamp(prog * 3 - i))
        s += f'<line x1="-170" y1="{-230 + i * 24}" x2="{f(-170 + w)}" y2="{-230 + i * 24}" stroke="{ink}" stroke-width="5" stroke-linecap="round"/>'
    return _g(p, '<rect x="-12" y="-120" width="24" height="120" fill="#6b4423"/>' + _shadow(110) + '<rect x="-200" y="-280" width="400" height="260" rx="10" fill="#8c6a43"/>' + f'<rect x="-188" y="-268" width="376" height="236" rx="4" fill="{bg}"/>' + s)


def pr_fence(p, t):
    c = p.get("color", "#c58b4e")
    n = int(p.get("count", 6))
    s = "".join(f'<path d="M{i * 62 - 20} 0 L{i * 62 - 20} -112 L{i * 62 - 5} -128 L{i * 62 + 10} -112 L{i * 62 + 10} 0Z" fill="{K.shade(c, -0.06 * (i % 2))}"/>' for i in range(n))
    w = n * 62
    return _g(p, f'<g transform="translate({-w / 2 + 20},0)">{s}<rect x="-30" y="-92" width="{w}" height="14" fill="{K.shade(c, -0.2)}"/><rect x="-30" y="-44" width="{w}" height="14" fill="{K.shade(c, -0.2)}"/></g>')


def pr_rock(p, t):
    c = p.get("color", "#8d93a0")
    return _g(p, _shadow(90) + f'<path d="M-90 0 L-80 -50 L-40 -86 L10 -94 L58 -70 L88 -24 L96 0Z" fill="{c}"/><path d="M10 -94 L58 -70 L88 -24 L96 0 L30 0 L24 -50Z" fill="{K.shade(c, -0.18)}"/><path d="M-40 -86 L10 -94 L-4 -60 L-50 -56Z" fill="{K.shade(c, 0.12)}"/>')


def pr_cloud(p, t):
    c = p.get("color", "#ffffff")
    dx = (t * float(p.get("drift", 14))) % 40
    return _g(p, f'<g transform="translate({f(dx)},0)" fill="{c}" opacity="0.95"><ellipse cx="0" cy="-60" rx="110" ry="36"/><ellipse cx="-50" cy="-84" rx="52" ry="42"/><ellipse cx="22" cy="-100" rx="62" ry="52"/><ellipse cx="74" cy="-76" rx="44" ry="34"/></g>')


def pr_flag(p, t):
    c = p.get("color", "#e5484d")
    top, hh = -250, 100
    upper = " ".join(f"L{i * 10} {f(top + math.sin(t * 5 - i * 0.5) * 6 * (i / 12))}" for i in range(0, 13))
    lower = " ".join(f"L{i * 10} {f(top + hh + math.sin(t * 5 - i * 0.5) * 6 * (i / 12))}" for i in range(12, -1, -1))
    return _g(p, _shadow(30) + '<rect x="-5" y="-280" width="10" height="280" rx="4" fill="#9aa0a8"/><circle cx="0" cy="-284" r="8" fill="#f2c230"/>'
              f'<path d="M5 {top} {upper} {lower}Z" fill="{c}" transform="translate(0,0)"/>')


PROPS = {"table": pr_table, "chair": pr_chair, "sofa": pr_sofa, "laptop": pr_laptop, "phone": pr_phone, "bulb": pr_bulb, "plant": pr_plant,
         "tv": pr_tv, "clock": pr_clock, "cup": pr_cup, "car": pr_car, "rocket": pr_rocket, "campfire": pr_campfire, "tent": pr_tent,
         "signpost": pr_signpost, "trophy": pr_trophy, "balloon": pr_balloon, "gift": pr_gift, "coins": pr_coins, "gear": pr_gear,
         "arrow": pr_arrow, "heart": pr_heart, "star": pr_star, "board": pr_board, "fence": pr_fence, "rock": pr_rock, "cloud": pr_cloud, "flag": pr_flag}


# ------------------------------------------------------------------ backgrounds
def _rect(x, y, w, h, fill, extra=""):
    return f'<rect x="{f(x)}" y="{f(y)}" width="{f(w)}" height="{f(h)}" fill="{fill}" {extra}/>'


def _buildings(px, f_, seed, n, y_base, h0, h1, w0, w1, col, win_col=None, lit=0.0, step=118, wrap=2300):
    out = ""
    for i in range(n):
        bw, bh = w0 + K.rnd(seed, i) * (w1 - w0), h0 + K.rnd(seed + 1, i) * (h1 - h0)
        x = (i * step + px(f_)) % wrap - 200
        out += _rect(x, y_base - bh, bw, bh + 4, K.shade(col, -0.05 * (i % 3)))
        if win_col:
            cols, rows = max(1, int(bw // 34)), max(1, int(bh // 46))
            for r in range(rows):
                for c in range(cols):
                    on = K.rnd(seed + 2, i * 97 + r * 13 + c) < lit
                    if on or lit == 0:
                        out += _rect(x + 10 + c * 34, y_base - bh + 14 + r * 46, 18, 26, win_col, f'opacity="{0.9 if on else 0.28}"')
    return out


def p_city(t, tod, cam_x, ext, px, top, bot, bg, k):
    night = tod == "night"
    defs, body = K._sky_bodies(t, tod, top, ext, px, k)
    far = K.mix(bot, "#1a2447" if night else "#7d8fb0", 0.55)
    mid = K.mix(bot, "#0e1530" if night else "#4f6285", 0.7)
    body += _buildings(px, 0.12, 31, 19, 800, 220, 520, 80, 160, far, "#ffd86b" if night else "#cfe3ff", 0.18 if night else 0.0)
    hd, hb = K._haze(bot, 480, 820, 0.5, "hazeC")
    defs += hd
    body += hb
    body += _buildings(px, 0.3, 37, 15, 880, 300, 700, 110, 210, mid, "#ffd86b" if night else "#dcecff", 0.45 if night else 0.0, step=165, wrap=2500)
    body += _rect(-200, 880, W_ + 400, 200, "#3a3d48") + _rect(-200, 850, W_ + 400, 34, "#9aa0ad") + _rect(-200, 846, W_ + 400, 6, "#7d838f")
    for i in range(14):
        body += _rect(i * 180 - 100, 985, 90, 8, "#e8e0b0", 'opacity="0.8"')
    if night:
        for i in range(4):
            lx = 260 + i * 540
            body += f'<circle cx="{lx}" cy="700" r="170" fill="url(#lampG)" opacity="0.55"/>' + _rect(lx - 5, 700, 10, 150, "#2a2f3a") + _rect(lx - 22, 692, 44, 12, "#ffe08a")
    return defs, body


def p_classroom(t, tod, cam_x, ext, px, top, bot, bg, k):
    night = tod == "night"
    defs = K.grad_lin("floorC", [(0, "#b98a54"), (1, "#8a6338")]) + K.grad_lin("winC", [(0, "#7cc7ff" if not night else "#0a1a3d"), (1, "#d9f3ff" if not night else "#25406b")])
    body = _rect(0, 770, W_, 310, "url(#floorC)") + _rect(0, 760, W_, 14, "#6b4a2b")
    body += _rect(60, 150, 360, 400, "#8c6a43") + _rect(76, 166, 328, 368, "url(#winC)") + _rect(236, 166, 8, 368, "#8c6a43") + _rect(76, 340, 328, 8, "#8c6a43")
    body += _rect(560, 150, 820, 360, "#8c6a43") + _rect(578, 168, 784, 324, "#2f5d4a") + _rect(560, 506, 820, 16, "#6b4a2b")
    for i, (x, y, w) in enumerate(((620, 240, 300), (620, 290, 220), (1040, 240, 240), (1040, 290, 160))):
        body += f'<line x1="{x}" y1="{y}" x2="{x + w}" y2="{y}" stroke="#f4f4ee" stroke-width="6" stroke-linecap="round" opacity="0.7"/>'
    body += f'<circle cx="1560" cy="190" r="70" fill="#d8b778"/><circle cx="1560" cy="190" r="60" fill="#fffaf0"/><line x1="1560" y1="190" x2="1560" y2="146" stroke="#222" stroke-width="5"/><line x1="1560" y1="190" x2="1588" y2="200" stroke="#222" stroke-width="4"/>'
    body += _rect(1500, 360, 170, 220, "#f2c230") + _rect(1516, 378, 138, 100, "#fff6c8") + _rect(1530, 500, 110, 14, "#d4a017")
    for i in range(5):
        body += _rect(60 + i * 380, 820, 230, 20, "#a0683a") + _rect(90 + i * 380, 840, 14, 120, "#6b4a2b") + _rect(250 + i * 380, 840, 14, 120, "#6b4a2b")
    return defs, body


def p_kitchen(t, tod, cam_x, ext, px, top, bot, bg, k):
    night = tod == "night"
    defs = K.grad_lin("winK", [(0, "#7cc7ff" if not night else "#0a1a3d"), (1, "#d9f3ff" if not night else "#25406b")])
    body = ""
    for gx in range(0, W_, 70):
        body += f'<line x1="{gx}" y1="{-int(ext) if False else 0}" x2="{gx}" y2="700" stroke="#d9cdb5" stroke-width="2" opacity="0.6"/>'
    for gy in range(0, 700, 70):
        body += f'<line x1="0" y1="{gy}" x2="{W_}" y2="{gy}" stroke="#d9cdb5" stroke-width="2" opacity="0.6"/>'
    body += _rect(0, 880, W_, 200, "#9a8a76")
    for i in range(0, W_, 120):
        for j, y in enumerate(range(880, 1080, 100)):
            body += _rect(i + (60 if j % 2 else 0), y, 118, 98, "#b8a78f" if (i // 120 + j) % 2 else "#a39380")
    body += _rect(80, 130, 640, 300, "#c58b4e") + "".join(_rect(90 + i * 210, 142, 200, 276, "#d89d5d") + _rect(190 + i * 210, 260, 8, 50, "#6b4423") for i in range(3))
    body += _rect(780, 150, 400, 330, "#8c6a43") + _rect(796, 166, 368, 298, "url(#winK)") + _rect(974, 166, 12, 298, "#8c6a43")
    body += _rect(0, 630, W_, 34, "#b8a58a") + _rect(0, 664, W_, 250, "#e8dcc8") + "".join(_rect(20 + i * 250, 680, 230, 210, "#f2e8d5") + _rect(120 + i * 250, 700, 30, 8, "#6b4423") for i in range(8))
    body += _rect(1300, 560, 360, 70, "#4a4f5a") + f'<ellipse cx="1480" cy="560" rx="80" ry="14" fill="#2a2f3a"/><rect x="1410" y="470" width="140" height="92" rx="8" fill="#9aa0ad"/>'
    for i in range(3):
        sx = 1480 + math.sin(t * 2 + i * 2) * 14
        body += f'<path d="M{f(sx)} {f(450 - ((t * 40 + i * 50) % 150))} q-12 -20 0 -40" fill="none" stroke="#fff" stroke-width="6" stroke-linecap="round" opacity="0.35"/>'
    return defs, body


def p_office(t, tod, cam_x, ext, px, top, bot, bg, k):
    night = tod == "night"
    defs = K.grad_lin("winO", [(0, "#7cc7ff" if not night else "#0a1633"), (1, "#eaf6ff" if not night else "#26406e")])
    body = _rect(0, 800, W_, 280, "#5a6a82") + _rect(0, 790, W_, 14, "#46556b")
    body += _rect(90, 110, 1000, 540, "#46556b") + _rect(106, 126, 968, 508, "url(#winO)")
    body += _buildings(px, 0.1, 61, 14, 640, 120, 360, 60, 120, "#1a2447" if night else "#9fb4d4", "#ffd86b" if night else None, 0.35 if night else 0.0, step=70, wrap=1100).replace('x="-', 'x="')
    body += "".join(_rect(106 + i * 242, 126, 10, 508, "#46556b") for i in range(1, 4)) + _rect(106, 380, 968, 10, "#46556b")
    body += _rect(1340, 160, 440, 600, "#8c6a43") + "".join(_rect(1352, 172 + i * 148, 416, 8, "#6b4a2b") for i in range(1, 4))
    for r in range(4):
        x = 1360
        for c in range(9):
            bw = 28 + K.rnd(71, r * 9 + c) * 14
            body += _rect(x, 180 + r * 148 + (120 - 100), bw, 100, ["#d33a3a", "#2a6fdb", "#3aa655", "#f2c230", "#8a4fd3"][(r + c) % 5])
            x += bw + 4
    for i in range(3):
        body += _rect(240 + i * 300, 0, 160, 10, "#fff6c8", 'opacity="0.9"')
    return defs, body


def p_space(t, tod, cam_x, ext, px, top, bot, bg, k):
    defs = (K.grad_rad("nebA", "#7a3cff", 0.45, 0.0) + K.grad_rad("nebB", "#00c2d1", 0.32, 0.0) + K.grad_rad("planetG", "#ffb36b", 1.0, 1.0)
            + '<radialGradient id="planetS" cx="0.35" cy="0.3" r="0.8"><stop offset="0" stop-color="#ffd6a0"/><stop offset="0.6" stop-color="#d9773a"/><stop offset="1" stop-color="#5a2a18"/></radialGradient>'
            + '<radialGradient id="earthS" cx="0.35" cy="0.3" r="0.8"><stop offset="0" stop-color="#7ec8ff"/><stop offset="0.6" stop-color="#2a6fdb"/><stop offset="1" stop-color="#0a1f55"/></radialGradient>')
    body = f'<circle cx="{f(500 + px(0.04))}" cy="300" r="520" fill="url(#nebA)"/><circle cx="{f(1500 + px(0.04))}" cy="560" r="480" fill="url(#nebB)"/>'
    body += K._stars(t, n=150, seed=5.0, ymax=H_ - 200, ymin=-ext)
    pxx = 1400 + px(0.06)
    body += f'<g transform="translate({f(pxx)},260)"><ellipse cx="0" cy="0" rx="250" ry="52" fill="none" stroke="#d9b26b" stroke-width="22" opacity="0.8" transform="rotate(-18)"/><circle r="130" fill="url(#planetS)"/>'
    body += '<ellipse cx="0" cy="0" rx="250" ry="52" fill="none" stroke="#e8cc96" stroke-width="16" opacity="0.9" transform="rotate(-18)" clip-path="inset(50% 0 0 0)"/></g>'
    body += f'<circle cx="{f(420 + px(0.03))}" cy="220" r="54" fill="url(#earthS)"/><circle cx="{f(430 + px(0.03))}" cy="212" r="20" fill="#3aa655" opacity="0.7"/>'
    body += f'<path d="M-200 {H_ - 140} Q300 {H_ - 260} 760 {H_ - 170} T1700 {H_ - 190} T2200 {H_ - 150} L2200 {H_} L-200 {H_}Z" fill="#6a6f7d" transform="translate({f(px(0.35))},0)"/>'
    body += f'<path d="M-200 {H_ - 80} Q400 {H_ - 170} 900 {H_ - 100} T2200 {H_ - 110} L2200 {H_} L-200 {H_}Z" fill="#4a4e5a" transform="translate({f(px(0.6))},0)"/>'
    for i in range(9):
        cx = (i * 260 + 80 + px(0.6)) % 2300 - 200
        body += f'<ellipse cx="{f(cx)}" cy="{H_ - 34 + (i % 3) * 14}" rx="{50 + (i % 4) * 14}" ry="{12 + (i % 3) * 3}" fill="#363a45"/>'
    return defs, body


def p_mountain(t, tod, cam_x, ext, px, top, bot, bg, k):
    night = tod == "night"
    defs, body = K._sky_bodies(t, tod, top, ext, px, k)
    far = K.mix(bot, "#2a3a66" if night else "#9fb4d4", 0.7)
    midc = K.mix(bot, "#1a2547" if night else "#5f7aa6", 0.75)

    def peaks(f_, seed, base, h0, h1, col, cap):
        out = ""
        for i in range(9):
            x = (i * 300 + px(f_)) % 2700 - 350
            hh = h0 + K.rnd(seed, i) * (h1 - h0)
            wv = 260 + K.rnd(seed + 1, i) * 140
            out += f'<path d="M{f(x - wv)} {base} L{f(x)} {f(base - hh)} L{f(x + wv)} {base}Z" fill="{col}"/>'
            if cap:
                out += f'<path d="M{f(x - wv * 0.28)} {f(base - hh * 0.72)} L{f(x)} {f(base - hh)} L{f(x + wv * 0.28)} {f(base - hh * 0.72)} L{f(x + wv * 0.1)} {f(base - hh * 0.8)} L{f(x)} {f(base - hh * 0.7)} L{f(x - wv * 0.12)} {f(base - hh * 0.8)}Z" fill="#f4f8ff"/>'
        return out
    body += peaks(0.1, 81, 760, 360, 560, far, True)
    hd, hb = K._haze(bot, 480, 780, 0.5, "hazeMt")
    defs += hd
    body += hb + peaks(0.25, 83, 840, 260, 420, midc, True)
    body += f'<path d="M-100 900 Q500 820 1000 890 T2100 870 L2100 1080 L-100 1080Z" fill="{"#dfe8f2" if not night else "#8fa3c4"}" transform="translate({f(px(0.5))},0)"/>'
    for i in range(16):
        x = (i * 170 + px(0.55)) % 2300 - 150
        hh = 150 + K.rnd(85, i) * 120
        body += f'<path d="M{f(x - 44)} 930 L{f(x)} {f(930 - hh)} L{f(x + 44)} 930Z" fill="{"#2f6b4a" if not night else "#10311f"}"/><path d="M{f(x - 30)} {f(930 - hh * 0.5)} L{f(x)} {f(930 - hh)} L{f(x + 30)} {f(930 - hh * 0.5)}Z" fill="#eaf4f0" opacity="0.8"/>'
    return defs, body


def p_beach(t, tod, cam_x, ext, px, top, bot, bg, k):
    night = tod == "night"
    defs, body = K._sky_bodies(t, tod, top, ext, px, k)
    defs += K.grad_lin("seaB", [(0, "#1c9bb8" if not night else "#0d2a55"), (1, "#7fe3e6" if not night else "#1c4a85")]) + K.grad_lin("sandB", [(0, "#f2d9a6" if not night else "#6a6a7a"), (1, "#e0c083" if not night else "#4a4a5c")])
    body += _rect(-100, 600, W_ + 200, 190, "url(#seaB)")
    for i in range(8):
        y = 630 + i * 20
        body += f'<path d="M-100 {y} ' + "".join(f"q60 {-10 + math.sin(t * 1.4 + i + j * 0.8) * 8} 120 0 " for j in range(20)) + f'" fill="none" stroke="#fff" stroke-width="3" opacity="{0.28 - i * 0.02}" transform="translate({f(px(0.3) % 120)},0)"/>'
    body += _rect(-100, 770, W_ + 200, 310, "url(#sandB)")
    foam = 790 + math.sin(t * 1.2) * 12
    body += f'<path d="M-100 {f(foam)} ' + "".join(f"q50 {18 + math.sin(t + j) * 6} 100 0 " for j in range(24)) + f'L2300 760 L-100 760Z" fill="#fff" opacity="0.75" transform="translate({f(px(0.5) % 100)},0)"/>'
    tx = 220 + px(0.8)
    sw = math.sin(t * 1.3) * 3
    body += f'<path d="M{f(tx)} 900 Q{f(tx + 40)} 700 {f(tx + 10 + sw)} 480" fill="none" stroke="#8a5a34" stroke-width="30" stroke-linecap="round"/>'
    for i in range(7):
        a = -150 + i * 50 + sw * 2
        body += f'<g transform="translate({f(tx + 10 + sw)},480) rotate({f(a)})"><path d="M0 0 Q70 -50 190 10 Q80 -10 0 14Z" fill="{["#2f8f4e", "#3aa655"][i % 2]}"/></g>'
    return defs, body


def p_studio(t, tod, cam_x, ext, px, top, bot, bg, k):
    defs = K.grad_lin("floorS", [(0, K.shade(bot, -0.12)), (1, K.shade(bot, -0.3))]) + K.grad_rad("spotS", "#ffffff", 0.55, 0.0)
    body = _rect(0, 800, W_, 280, "url(#floorS)") + _rect(0, 796, W_, 8, K.shade(bot, -0.08))
    body += f'<ellipse cx="960" cy="920" rx="760" ry="150" fill="url(#spotS)"/>'
    return defs, body


def p_blueprint(t, tod, cam_x, ext, px, top, bot, bg, k):
    defs = K.grad_rad("bpG", "#2a6fdb", 0.35, 0.0)
    body = f'<ellipse cx="960" cy="420" rx="1100" ry="700" fill="url(#bpG)"/>'
    y0 = int(-ext // 60 * 60)
    for x in range(0, W_ + 1, 60):
        body += f'<line x1="{x}" y1="{y0}" x2="{x}" y2="{H_}" stroke="#4a90e2" stroke-width="{3 if x % 300 == 0 else 1.5}" opacity="{0.5 if x % 300 == 0 else 0.22}"/>'
    for y in range(y0, H_ + 1, 60):
        body += f'<line x1="0" y1="{y}" x2="{W_}" y2="{y}" stroke="#4a90e2" stroke-width="{3 if y % 300 == 0 else 1.5}" opacity="{0.5 if y % 300 == 0 else 0.22}"/>'
    body += '<line x1="0" y1="830" x2="1920" y2="830" stroke="#9cc8ff" stroke-width="4" opacity="0.8"/>'
    for x in range(0, W_, 120):
        body += f'<line x1="{x}" y1="830" x2="{x}" y2="846" stroke="#9cc8ff" stroke-width="3" opacity="0.8"/>'
    return defs, body


def p_gradient(t, tod, cam_x, ext, px, top, bot, bg, k):
    defs = K.grad_lin("floorG", [(0, K.shade(bot, -0.1), 0.0), (1, K.shade(bot, -0.25), 0.55)])
    body = ""
    for i in range(14):
        x = (K.rnd(91, i) * 2100 + t * (6 + i) + px(0.05 + (i % 4) * 0.05)) % 2200 - 140
        y = -ext + K.rnd(92, i) * (H_ + ext - 200)
        body += f'<circle cx="{f(x)}" cy="{f(y)}" r="{f(40 + K.rnd(93, i) * 120)}" fill="#fff" opacity="{f(0.04 + 0.06 * K.rnd(94, i))}"/>'
    body += _rect(0, 820, W_, 260, "url(#floorG)")
    return defs, body


def p_image(t, tod, cam_x, ext, px, top, bot, bg, k):
    href = str(bg.get("href") or "")
    if not href.startswith("data:image/"):
        return "", ""
    return "", f'<image href="{href}" x="0" y="{f(-ext)}" width="{W_}" height="{f(H_ + ext)}" preserveAspectRatio="xMidYMid slice"/>'


W_, H_ = 1920, 1080
PRESETS = {"city": p_city, "classroom": p_classroom, "kitchen": p_kitchen, "office": p_office, "space": p_space, "mountain": p_mountain,
           "beach": p_beach, "studio": p_studio, "blueprint": p_blueprint, "gradient": p_gradient, "image": p_image}
SKY = {
    ("city", "day"): ("#8ec5ff", "#e6f2ff"), ("city", "dusk"): ("#5b4b8a", "#ffa066"), ("city", "night"): ("#0b1030", "#2a3b6e"),
    ("classroom", "day"): ("#f4e9cf", "#e6d3a8"), ("classroom", "night"): ("#2a2538", "#1b1727"),
    ("kitchen", "day"): ("#f5efe3", "#e8dcc8"), ("kitchen", "night"): ("#2f2a3a", "#1d1a26"),
    ("office", "day"): ("#dfe6ee", "#c9d3df"), ("office", "night"): ("#1d2438", "#121726"),
    ("space", "day"): ("#02030a", "#141a3a"), ("space", "night"): ("#02030a", "#141a3a"),
    ("mountain", "day"): ("#7cc4ff", "#eaf6ff"), ("mountain", "dusk"): ("#ff9a6a", "#ffd9a0"), ("mountain", "night"): ("#0a1633", "#26406e"),
    ("beach", "day"): ("#6ec6ff", "#d9f3ff"), ("beach", "dusk"): ("#ff8a5c", "#ffd39a"), ("beach", "night"): ("#0a1a3d", "#25406b"),
    ("studio", "day"): ("#f3f5f9", "#dfe5ee"), ("blueprint", "day"): ("#0b2545", "#13315c"), ("gradient", "day"): ("#2b2d6e", "#e0508a"),
    ("image", "day"): ("#101418", "#101418"),
}
INDOOR_NIGHT = ("#6a5a9a", 0.25, -0.15)
TONES = {"classroom": {"day": (None, 0.0, 0.0), "night": INDOOR_NIGHT}, "kitchen": {"day": (None, 0.0, 0.0), "night": INDOOR_NIGHT},
         "office": {"day": (None, 0.0, 0.0), "night": INDOOR_NIGHT}, "studio": {"day": (None, 0.0, 0.0)}, "blueprint": {"day": (None, 0.0, 0.0)},
         "gradient": {"day": (None, 0.0, 0.0)}, "image": {"day": (None, 0.0, 0.0)}}


# ------------------------------------------------------------------ effects (screen space)
def fx_godrays(t, box, opts):
    x0, y0, w, h = box
    out = ""
    for i in range(5):
        a = 0.5 + 0.5 * math.sin(t * 0.6 + i * 1.7)
        xs = x0 + w * (0.05 + i * 0.17)
        out += f'<polygon points="{f(xs)},{f(y0)} {f(xs + w * 0.1)},{f(y0)} {f(xs + w * 0.1 + h * 0.5)},{f(y0 + h)} {f(xs + h * 0.5 - w * 0.08)},{f(y0 + h)}" fill="url(#rayG)" opacity="{f(0.25 + 0.3 * a)}"/>'
    return out


def fx_confetti(t, box, opts):
    x0, y0, w, h = box
    cols = ["#ff5a5a", "#ffb11a", "#f4e04d", "#4cd964", "#4cc3ff", "#a07aff", "#ff6bd6"]
    out = ""
    for i in range(70):
        sp = 120 + K.rnd(101, i) * 160
        y = y0 + (K.rnd(102, i) * h + t * sp) % (h + 60) - 30
        x = x0 + (K.rnd(103, i) * w + math.sin(t * 2 + i) * 40) % w
        out += f'<rect x="-7" y="-4" width="14" height="8" fill="{cols[i % 7]}" transform="translate({f(x)},{f(y)}) rotate({f(t * 200 + i * 40)}) scale(1,{f(0.4 + 0.6 * abs(math.sin(t * 4 + i)))})"/>'
    return out


def fx_leaves(t, box, opts):
    x0, y0, w, h = box
    cols = ["#d9772b", "#e0a030", "#b5482a", "#8a9a2b"]
    out = ""
    for i in range(20):
        y = y0 + (K.rnd(105, i) * h + t * (50 + K.rnd(106, i) * 60)) % (h + 60) - 30
        x = x0 + (K.rnd(107, i) * w + math.sin(t * 1.3 + i) * 80 + t * 20) % w
        out += f'<ellipse cx="0" cy="0" rx="16" ry="8" fill="{cols[i % 4]}" transform="translate({f(x)},{f(y)}) rotate({f(t * 90 + i * 50)})"/>'
    return out


def fx_bubbles(t, box, opts):
    x0, y0, w, h = box
    out = ""
    for i in range(26):
        y = y0 + h - (K.rnd(108, i) * h + t * (40 + K.rnd(109, i) * 70)) % (h + 60) + 30
        x = x0 + (K.rnd(110, i) * w + math.sin(t * 1.5 + i) * 30) % w
        r = 8 + K.rnd(111, i) * 26
        out += f'<circle cx="{f(x)}" cy="{f(y)}" r="{f(r)}" fill="url(#bubG)" stroke="#fff" stroke-width="2" opacity="0.7"/><circle cx="{f(x - r * 0.35)}" cy="{f(y - r * 0.35)}" r="{f(r * 0.18)}" fill="#fff" opacity="0.8"/>'
    return out


def fx_lightning(t, box, opts):
    x0, y0, w, h = box
    every = float(opts.get("every", 3.7))
    ph = t % every
    if ph > 0.45:
        return ""
    a = (0.7 if ph < 0.1 else 0.35 if ph < 0.2 else 0.5 if ph < 0.28 else 0.2) * (1 - ph / 0.6)
    n = int(t // every)
    bx = x0 + w * (0.2 + 0.6 * K.rnd(112, n))
    pts, x, y = [], bx, y0
    for j in range(7):
        pts.append(f"{f(x)},{f(y)}")
        x += (K.rnd(113, n * 7 + j) - 0.5) * 120
        y += h * 0.13
    bolt = f'<polyline points="{" ".join(pts)}" fill="none" stroke="#fff" stroke-width="7" stroke-linejoin="round" opacity="{f(min(1, a * 2))}"/>' if ph < 0.2 else ""
    return f'<rect x="{f(x0)}" y="{f(y0)}" width="{f(w)}" height="{f(h)}" fill="#dfe9ff" opacity="{f(a)}"/>{bolt}'


def fx_grain(t, box, opts):
    x0, y0, w, h = box
    n = int(t * 24)
    out = ""
    for i in range(110):
        out += f'<rect x="{f(x0 + K.rnd(120 + n % 7, i) * w)}" y="{f(y0 + K.rnd(130 + n % 5, i) * h)}" width="3" height="3" fill="{"#fff" if i % 2 else "#000"}" opacity="0.10"/>'
    return out


def fx_letterbox(t, box, opts):
    x0, y0, w, h = box
    bar = h * float(opts.get("size", 0.11)) if isinstance(opts, dict) else h * 0.11
    return _rect(x0, y0, w, bar, "#000") + _rect(x0, y0 + h - bar, w, bar, "#000")


FX = {"godrays": fx_godrays, "confetti": fx_confetti, "leaves": fx_leaves, "bubbles": fx_bubbles, "lightning": fx_lightning, "grain": fx_grain, "letterbox": fx_letterbox}
DEFS = (K_DEFS := "")


def register(kit):
    """Plug everything into scene_kit (called once at the bottom of scene_kit.py)."""
    global K
    K = kit
    kit.PROPS.update(PROPS)
    kit.EXTRA_PRESETS.update(PRESETS)
    kit.EXTRA_SKY.update(SKY)
    kit.EXTRA_FX.update(FX)
    kit.INDOOR_TONE.update(TONES)
    kit.EXTRA_DEFS += (K.grad_lin("rayG", [(0, "#fff6c8", 0.5), (1, "#fff6c8", 0.0)], 0, 0, 0, 1)
                       + '<radialGradient id="bubG" cx="0.5" cy="0.5" r="0.5"><stop offset="0" stop-color="#fff" stop-opacity="0.03"/><stop offset="0.8" stop-color="#bfe6ff" stop-opacity="0.18"/><stop offset="1" stop-color="#fff" stop-opacity="0.55"/></radialGradient>')
    kit.EMISSIVE |= {"campfire", "bulb", "laptop", "phone", "tv", "arrow", "star", "heart"}
