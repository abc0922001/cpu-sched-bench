---
version: alpha
name: Retool
description: "Build, deploy, and manage internal tools with Retool's unified engine. Connect to any database, API, or LLM. Leverage AI throughout your business."
sourceUrl: "https://www.retool.com"

colors:
  primary: "#518dd2"
  on-primary: "#ffffff"
  background: "#151515"
  surface: "#242424"
  border: "#433e38"
  text: "#e9ebdf"
  text-muted: "#151515"
  accent: "#433e38"

typography:
  display:
    fontFamily: "saansFont, saansFont Fallback, sans-serif"
    fontSize: 45px
    fontWeight: 300
    lineHeight: 1.05
    letterSpacing: -0.449231px
  heading:
    fontFamily: "saansFont, saansFont Fallback, sans-serif"
    fontSize: 45px
    fontWeight: 300
    lineHeight: 1.05
    letterSpacing: -0.449231px
  body:
    fontFamily: "saansFont, saansFont Fallback, sans-serif"
    fontSize: 22px
    fontWeight: 380
    lineHeight: 1.2
    letterSpacing: -0.224615px
  mono:
    fontFamily: "ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, Liberation Mono, Courier New, monospace"
    fontSize: 12px
    fontWeight: 400
    lineHeight: 1.33
    letterSpacing: 0.132308px

spacing:
  base: 2px
  scale: [2, 4, 6, 8, 10, 12, 14, 16, 20, 24]

radius:
  sm: 4px
  md: 5px
  lg: 16px
  xl: 24px
  pill: 9999px

shadows:
  card: "rgb(255, 255, 255) 0px 0px 0px 0px, rgb(233, 234, 231) 0px 0px 0px 1px, rgba(0, 0, 0, 0) 0px 0px 0px 0px"
  elevated: "rgb(255, 255, 255) 0px 0px 0px 0px, rgb(233, 234, 231) 0px 0px 0px 1px, rgba(0, 0, 0, 0) 0px 0px 0px 0px"

motion:
  duration-fast: 200ms
  duration-base: 400ms
  duration-slow: 600ms
  easing: "cubic-bezier(0.72, 0, 0.12, 1)"

breakpoints: [400px, 544px, 640px, 768px, 1024px, 1200px, 1280px, 1440px, 1441px, 1920px, 2240px]
---

## Rationale

Retool positions itself as an enterprise-grade internal tools platform trusted by 10,000+ teams. The design system reflects this maturity: a dark mode palette with carefully restrained contrast, a single custom typeface (Saans) at generous scales, and a color vocabulary anchored by a mid-tone blue primary (#518dd2) rather than a vivid accent. The system is built for long production workflows, not conversion funnels—the measured tokens reveal a designer's discipline in holding back, choosing legibility and calm over novelty. The display and heading scales sit identically at 45px with light weight (300) and tight negative letter-spacing, signaling editorial confidence. This is a B2B platform where users build, not browse; the interface recedes to let application logic breathe.

The dark background (#151515) with elevated surfaces (#242424) and a muted, warm-beige text color (#e9ebdf) create a professional coding environment aesthetic—reminiscent of IDE dark themes. This choice supports both brand positioning and practical ergonomics for teams spending hours in the interface. The border color (#433e38) is intentionally desaturated and warm, avoiding harsh grays and maintaining visual cohesion. There are no bright warnings or playful accents; instead, the primary blue is the single visual lever for hierarchy and CTAs, reinforcing focus.

Spacing and motion values are moderate and predictable: a 2px base unit scaling in standard increments, motion durations between 200–600ms with a custom cubic-bezier easing that feels slightly snappier than linear but not jarring. Shadows are understated—a 1px border-like stroke rather than drop shadows—keeping the interface flat and modern. The 11 breakpoints spanning 400px to 2240px indicate a design system built from mobile to ultra-wide, yet one that prioritizes the desktop production environment where most work happens.

## 1. Visual Theme & Atmosphere

Retool's interface emulates the working environment of engineers and data teams. The dark theme is not a cosmetic choice but a functional one: reducing eye strain during extended sessions and signaling technical credibility. The palette—deep charcoal background, medium-gray surfaces, warm stone accents—avoids the "neon-on-black" cliché of gaming or crypto aesthetics. Instead, it reads as a professional workspace: pragmatic, calm, and serious about the work being done inside it.

The single-color accent strategy (blue primary) means hierarchy relies on scale, weight, and position rather than color bombast. Secondary actions, inputs, and containers use surface colors and borders. This creates visual breathing room and trains users' eyes to seek the blue primary when they need to act. The choice reflects enterprise UX maturity: less decoration, more signal.

## 2. Color System

**Primary:** #518dd2 (mid-tone blue)
- Used for CTAs, active states, and key UI affordances
- Soft enough to live on dark backgrounds without glare
- Provides adequate contrast on both #151515 and #242424

**Neutral backbone:**
- **Background:** #151515 (near-black, app canvas)
- **Surface:** #242424 (card, panel, elevated regions; 36-level lift)
- **Text:** #e9ebdf (warm, off-white; nearly black text inverted)
- **Border:** #433e38 (warm taupe, desaturated; all dividers and edges)
- **Text-muted:** #151515 (same as background, for disabled/secondary text)

The warm bias in neutrals (#433e38 borders, #e9ebdf text) prevents the interface from feeling cold or clinical. This is not a pure grayscale system; it has subtle warmth that suggests craft and intention. The border color is notably darker than typical "light gray" dividers in light-mode systems, maintaining visual separation while remaining recessive.

**Color relationships:** The ~144-level difference between background and surface (#151515 → #242424) is meaningful but not dramatic, creating subtle visual layering. The ~180-level difference between surface and text (#242424 → #e9ebdf) ensures comfortable reading without aggressive contrast.

## 3. Typography

**Type family:** Saans (custom) with monospace fallback for code
- Consistently applied: display, heading, and body all use Saans
- Reinforces brand cohesion and signals intentional design

**Scale and weight:**
- **Display/Heading:** 45px, weight 300, 1.05 line-height, -0.45px letter-spacing
  - Tight tracking (negative letter-spacing) adds sophistication and compresses the visual footprint
  - Light weight keeps large text airy and readable
  - Primarily used for hero and section headlines
- **Body:** 22px, weight 380, 1.2 line-height, -0.22px letter-spacing
  - Substantially larger than typical "body" (16–18px) on marketing sites
  - Reflects Retool's audience: technical, detail-oriented, expects clarity
  - Moderate weight (380) is heavier than display, improving reading comfort at longer lengths
- **Mono:** 12px, weight 400 (standard)
  - Code samples, API references, terminal output
  - System monospace stack ensures rendering fidelity across platforms

**Tracking rationale:** Negative letter-spacing across all scales reinforces the custom typeface and adds a refined, editorial feel. It's modern without being trendy.

## 4. Components & Patterns

**Shadows & elevation:** Both `card` and `elevated` shadows are identical and minimal—a 1px stroke in text color (#e9ebdf) with no blur. This is not a skeuomorphic or depth-based system. Elevation is communicated primarily through background color and position, not shadow depth. This keeps the interface flat, modern, and focused.

**Borders & dividers:** The #433e38 border color is the workhorse. All cards, inputs, modals, and panels likely use a subtle border rather than a drop shadow, maintaining visual clarity and edge definition.

**Button and CTA styling:** The primary blue (#518dd2) is reserved for primary actions. Secondary and tertiary buttons likely use transparent or surface-colored backgrounds with borders, maintaining visual hierarchy without creating cognitive overload.

**Radius:** Small (4px), medium (5px), large (16px), and extra-large (24px) options provide flexibility from tight utility buttons to generous card radii. The "pill" option (9999px) is available for toggle and badge components.

## 5. Spacing & Layout

**Base unit:** 2px
- Unusually small, allowing granular control over micro-spacing
- Enables tight, intentional layouts without pixel-pushing

**Scale:** [2, 4, 6, 8, 10, 12, 14, 16, 20, 24] multiples of base
- Reaching 24 × 2 = 48px at maximum, providing generous cushion for the largest sections
- The scale includes odd numbers (6, 10, 14, 20), avoiding rigid even-only progression and allowing custom, specific spacing decisions

**Application:** 
- Padding within components: likely 8–16px (4–8 base units)
- Gaps between sections: 24–48px depending on visual weight
- Margin from edge to first content: 16–24px on mobile, scaling up on desktop

**Breakpoints:** 11 points from 400px (large phone) to 2240px (ultra-wide monitor) signal responsive investment. The density of points (especially 1024–1441px) suggests careful attention to tablet and mid-range laptop experiences where much B2B work occurs.

## 6. Motion & Interaction

**Duration tiers:**
- **Fast (200ms):** Micro-interactions—hover states, dropdown toggles, focus indicators
- **Base (400ms):** Standard transitions—modal open/close, panel slide, page navigation
- **Slow (600ms):** Entrance animations, multi-step reveals, complex state changes

**Easing:** `cubic-bezier(0.72, 0, 0.12, 1)`
- Custom curve that starts fast and eases into the target (ease-out variant)
- Avoids linear (feels mechanical) and ease-in-out (feels sluggish)
- Creates a snappy, responsive feel appropriate for a tool where users expect instant feedback
- The curve's behavior—sharp early acceleration—suggests interactions that prioritize perceived speed and agency

**Application:** Loading spinners, button presses, form validation, drag-and-drop, panel expansions, and data table filtering likely all use these durations and easing to create a cohesive, fluid experience.

---

## Accessibility

### Contrast Ratios

**Primary text (#e9ebdf) on background (#151515):**
- Approximate luminance: #e9ebdf ≈ 0.84, #151515 ≈ 0.01
- Contrast ratio: ~18:1 (well above WCAG AAA 7:1)
- **Status:** Exceeds all standards; excellent readability

**Primary blue (#518dd2) on background (#151515):**
- Approximate luminance: #518dd2 ≈ 0.15
- Contrast ratio: ~6.5:1 (above WCAG AA 4.5:1, approaching AAA)
- **Status:** Meets AA; acceptable for interactive elements but may struggle in very small sizes or low-light conditions

**Primary blue (#518dd2) on surface (#242424):**
- Approximate luminance: #242424 ≈ 0.02
- Contrast ratio: ~7.5:1 (exceeds AA)
- **Status:** Strong; suitable for all button and link text

**Border (#433e38) on background (#151515):**
- Approximate luminance: #433e38 ≈ 0.06
- Contrast ratio: ~2.5:1
- **Status:** Below AA for text; acceptable only for decorative or non-text dividers. Borders should not carry semantic information without adequate contrast.

### Minimum Requirements

- **Touch targets:** All interactive elements (buttons, form inputs, tabs, radio buttons) must be at least 44×44px. Given the generous body size (22px) and likely padding of 8–16px, most default components should meet this. However, icon-only buttons and compact toolbars require explicit testing.
  
- **Focus indicators:** At minimum, a 2px solid outline in the primary blue (#518dd2) with 2px offset from the element boundary. This ensures keyboard users can identify their position. The high contrast of blue on dark backgrounds supports visibility.

- **Color-only signaling:** Do not rely solely on color (e.g., "green for success, red for error") without icons, text labels, or other visual markers for colorblind users.

- **Motion considerations:** The fast (200ms) and base (400ms) durations are safe for most users. Provide a `prefers-reduced-motion: reduce` media query to disable or significantly slow animations for users with vestibular disorders.

- **Typography:** At 22px body size, the system is generous. Ensure line-length (character count per line) stays between 45–75 characters for optimal readability. Tight letter-spacing (-0.22px) is acceptable at large sizes but should be tested with long-form content.
