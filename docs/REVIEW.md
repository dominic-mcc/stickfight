# Review Rubric

The standard is **a shipped commercial stylized action game**, not "good for a web demo",
not "impressive for procedural". Reviewers should be ruthless: the default verdict is
FAIL, and a system passes only by clearing every gate below.

Score each system 1–10. **7 is not a pass.** A system is done at 9+.

Calibration for the scale:
- **1–4** — broken, placeholder, or obviously programmer-art.
- **5–6** — works, but a player would notice it is amateur. *This is the most common
  score and the most important one to hand out honestly.*
- **7–8** — solid and competent, but something still reads as "web demo".
- **9–10** — indistinguishable from a shipped title. Would survive a storefront trailer.

## Universal gates (any failure = automatic fail)

- Console is clean. No errors, no warnings, no `NaN`, no shader compile spam.
- Holds 60fps at 1080p. No hitches during combat.
- Nothing pops in or out. Nothing z-fights. Nothing clips through anything.
- No untextured grey, no default three.js lambert-blue, no placeholder text.
- No linear interpolation where a curve belongs. No instant snap where a spring belongs.
- Zero per-frame allocation in hot paths.

## Per-system gates

**Rendering** — Is there a deliberate palette, or just "lights"? Do key/fill/rim actually
separate the subject from the background? Does the photoreal player rig sit in the same
world as the stylized monsters, or look pasted in? Is bloom controlled or blown out? Are
shadows crisp and correctly fit, or acne-ridden mush?

**Animation** — Does every action have anticipation, impact, and follow-through? Do feet
skate? Does secondary motion settle, or jiggle forever? Does a hit visibly bend the pose on
the frame it lands? Is the comedy in the *timing*, or just in extreme poses? Does the stick
stay in the hand?

**Combat** — Press attack 20 times at random cadences: does any input drop? Is
input-to-swing under 100ms? Does every landed hit produce all five of hitstop, shake, sound,
particle, knockback? Can you cancel into dodge when panicking? Does a swing that *looks*
like it should connect actually connect?

**AI** — Are the monsters funny, or just described as funny? Is each silhouette readable at
distance? Are telegraphs generous enough to react to? Do groups surround, or stack into one
vibrating pile? Does anything die without a satisfying physical overreaction?

**Environment** — Would you screenshot it? Is there depth layering and a focal centre, or a
flat field of scattered props? Does the ground read as a place, or a plane? Is scatter
poisson-spaced, or clumping like a bug?

**Camera** — Does it judder, ever? Does it clip the ground or the player? On obstruction,
does it pull in fast and ease out slow? Does shake punch and settle, or wobble? Does combat
framing keep the fight composed?

**Audio** — Does it sound synthesized-cheap or designed? Do repeated sounds vary, or
machine-gun identically? Does music actually groove and sit in a key? Does the mix duck and
breathe, or is everything at once?

**VFX** — Is every impact layered (spark + flash + shockwave + dust), or one puff? Does the
stick trail cut the air? Do additive effects bloom correctly (`toneMapped = false`)? Is
anything unpooled?

**UI** — Is the typography deliberate? Is every motion sprung, never linear? Is it legible
over a bright bloom-heavy scene? Does it look designed, or like default HTML?

**Performance** — Are percentiles tracked, not just averages? Does adaptive quality use
hysteresis? Does the overlay tell you what's actually wrong?

## Review method

Reviewers must **look at the game**, not only read the code:

```
node tools/screenshot.mjs --script default --out shots/<pass>
node tools/screenshot.mjs --script combat  --out shots/<pass>-combat
```

Then **Read the PNGs** and judge what is actually on screen. `report.json` carries console
errors, measured fps, draw calls, and triangle count.

A finding must be **specific and actionable**: name the file, the symptom, and what "good"
would look like. "Improve the lighting" is a useless note. "The key light is at 0.9
intensity with no rim, so the character silhouette dissolves into the ground plane at
`src/render/RenderSystem.js:84`" is a useful one.
