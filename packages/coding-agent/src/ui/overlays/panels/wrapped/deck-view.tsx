/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * omp Wrapped drawn by Tern: `el` nodes styled by `wrapped.css` (plus generated size classes). The page holds
 * the segmented progress bar, the deck (the card shown, the one leaving while a change animates, and two click
 * halves for back and next) and the keys. Each card is keyed by its index, so a new card's enter animation and
 * its progress segment's fill restart on every change.
 */
import type { JSXNode } from "@oh-my-pi/pi-tui";
import { installNativeStylesheet } from "@oh-my-pi/pi-tui/native/stylesheets";
import type {
	WrappedCard,
	WrappedDeck,
	WrappedMoment,
	WrappedVisual,
} from "../../../../modes/view-model/overlays/wrapped";
import css from "./wrapped.css" with { type: "text" };

/** Size classes `el` needs in place of inline styles: heights, widths, lefts, bottoms (0–100%), ring fill, fan angles. */
function sizeClasses(): string {
	const rules: string[] = [];
	for (let n = 0; n <= 100; n++)
		rules.push(
			`.wr .h${n}{height:${n}%}`,
			`.wr .w${n}{width:${n}%}`,
			`.wr .x${n}{left:${n}%}`,
			`.wr .y${n}{bottom:${n}%}`,
			`.wr .p${n}{--p:${n}%}`,
		);
	for (let deg = -90; deg <= 90; deg += 5)
		rules.push(`.wr .a${deg < 0 ? `m${-deg}` : deg}{transform:rotate(${deg}deg)}`);
	return rules.join("\n");
}

const STYLESHEET = `${css}\n${sizeClasses()}`;

/** Register Wrapped's stylesheet (the deck and the offer) for every native surface. */
export function installWrappedStylesheet(): void {
	installNativeStylesheet("omp-wrapped", STYLESHEET);
}

/** `share` (0–1) as a whole percentage for the size classes. */
function percent(share: number): number {
	return Math.max(0, Math.min(100, Math.round(share * 100)));
}

/** A deterministic 0–1 value per index (book heights). */
function wobble(i: number): number {
	const x = Math.sin(i * 12.9898 + 4.1) * 43758.5453;
	return x - Math.floor(x);
}

function Bars(props: { visual: Extract<WrappedVisual, { kind: "bars" }> }): JSXNode {
	const v = props.visual;
	const max = Math.max(1, ...v.values);
	const max2 = Math.max(1, ...(v.second ?? [1]));
	const hot = new Set(v.hot);
	return (
		<el tag="div" class="wr-chart">
			<el key="bars" tag="div" class="wr-bars">
				{v.values.map((value, i) => (
					<el key={`c${i}`} tag="div" class="wr-col">
						<el
							key="a"
							tag="div"
							class={`wr-b h${percent(value / max)}${hot.has(i) && !v.second ? " hot" : ""}${v.second ? " hot" : ""}`}
						/>
						{v.second ? <el key="b" tag="div" class={`wr-b two h${percent((v.second[i] ?? 0) / max2)}`} /> : null}
						{v.peak && hot.has(i) ? <el key="pk" tag="span" class="wr-pk" text={v.peak} /> : null}
					</el>
				))}
			</el>
			<el key="labels" tag="div" class="wr-lbls">
				{v.labels.map((label, i) => (
					<el key={`l${i}`} tag="span" text={label} />
				))}
			</el>
			{v.legend ? (
				<el key="legend" tag="div" class="wr-legend">
					<el key="a" tag="span">
						<el tag="span" class="wr-sw" />
						<el tag="span" text={v.legend[0]} />
					</el>
					<el key="b" tag="span">
						<el tag="span" class="wr-sw two" />
						<el tag="span" text={v.legend[1]} />
					</el>
				</el>
			) : null}
		</el>
	);
}

function Grid(props: { visual: Extract<WrappedVisual, { kind: "grid" }> }): JSXNode {
	const v = props.visual;
	const big = v.rows !== 7;
	const level = ["", "dim", "on"] as const;
	const swatch = ["on", "dim", "off"] as const;
	return (
		<el tag="div" class="wr-chart">
			<el key="grid" tag="div" class={`wr-grid ${big ? "big" : "r7"}`}>
				{v.cells.map((cell, i) => (
					<el key={`q${i}`} tag="div" class={`wr-q ${cell === null ? "nil" : level[cell]}`} />
				))}
			</el>
			{v.legend.length > 0 ? (
				<el key="legend" tag="div" class="wr-legend">
					{v.legend.map((label, i) => (
						<el key={`g${i}`} tag="span">
							<el tag="span" class={`wr-sw ${swatch[i] ?? ""}`} />
							<el tag="span" text={label} />
						</el>
					))}
				</el>
			) : null}
		</el>
	);
}

function Line(props: { visual: Extract<WrappedVisual, { kind: "line" }> }): JSXNode {
	const v = props.visual;
	const known = v.values.filter((x): x is number => x !== null);
	const max = Math.max(...known);
	const min = Math.min(...known);
	const first = v.values.findIndex(x => x !== null);
	const last = v.values.length - 1 - [...v.values].reverse().findIndex(x => x !== null);
	return (
		<el tag="div" class="wr-chart">
			<el key="line" tag="div" class="wr-line">
				{v.values.map((value, i) => {
					if (value === null) return <el key={`c${i}`} tag="div" class="wr-lc" />;
					const at = 10 + percent((value - min) / Math.max(1, max - min)) * 0.8;
					const y = Math.round(at);
					return (
						<el key={`c${i}`} tag="div" class="wr-lc">
							<el key="s" tag="div" class={`wr-stem h${y}`} />
							<el key="d" tag="div" class={`wr-dot y${y}`}>
								{i === first || i === last ? <el tag="span" class="v" text={`${value}`} /> : null}
							</el>
						</el>
					);
				})}
			</el>
			<el key="labels" tag="div" class="wr-lbls">
				{v.labels.map((label, i) => (
					<el key={`l${i}`} tag="span" text={label} />
				))}
			</el>
		</el>
	);
}

function Timeline(props: { visual: Extract<WrappedVisual, { kind: "timeline" }> }): JSXNode {
	const v = props.visual;
	const edge = (m: WrappedMoment) => (m.at <= 0.08 ? " start" : m.at >= 0.92 ? " end" : "");
	const [from, to] = v.span ?? [0, 0];
	return (
		<el tag="div" class="wr-chart">
			<el key="tl" tag="div" class={`wr-tl${v.night ? " night" : ""}`}>
				<el key="ln" tag="div" class="ln" />
				{v.span ? (
					<el key="sp" tag="div" class={`sp x${percent(from)} w${Math.max(1, percent(to) - percent(from))}`} />
				) : null}
				{v.points.map((m, i) => (
					<el key={`p${i}`} tag="div" class={`pt x${percent(m.at)}`} />
				))}
				{v.points.map((m, i) => (
					<el key={`l${i}`} tag="span" class={`lab x${percent(m.at)}${edge(m)}`} text={m.label} />
				))}
				{v.points.map((m, i) =>
					m.sub ? <el key={`s${i}`} tag="span" class={`sub x${percent(m.at)}${edge(m)}`} text={m.sub} /> : null,
				)}
			</el>
			{v.caption ? <el key="cap" tag="div" class="wr-cap" text={v.caption} /> : null}
		</el>
	);
}

function Tree(props: { visual: Extract<WrappedVisual, { kind: "tree" }> }): JSXNode {
	const v = props.visual;
	if (v.levels.length === 1) {
		const n = v.levels[0]!;
		const angles = Array.from({ length: n }, (_, i) =>
			n === 1 ? 0 : Math.round((-80 + (160 * i) / (n - 1)) / 5) * 5,
		);
		return (
			<el tag="div" class="wr-chart">
				<el key="fan" tag="div" class="wr-fan">
					{angles.map((deg, i) => (
						<el key={`r${i}`} tag="div" class={`wr-ray a${deg < 0 ? `m${-deg}` : deg}`} />
					))}
					<el key="root" tag="div" class="wr-root" />
				</el>
				{v.caption ? <el key="cap" tag="div" class="wr-cap" text={v.caption} /> : null}
			</el>
		);
	}
	const [first = 1, second = 0] = v.levels;
	return (
		<el tag="div" class="wr-chart">
			<el key="tree" tag="div" class="wr-tree">
				<el key="rt" tag="div" class="rt" />
				<el key="bus" tag="div" class="bus" />
				<el key="l1" tag="div" class="lvl">
					{Array.from({ length: first }, (_, i) => (
						<el key={`n${i}`} tag="div" class="nd" />
					))}
				</el>
				{second > 0 ? (
					<el key="l2" tag="div" class="lvl sm">
						{Array.from({ length: second }, (_, i) => (
							<el key={`n${i}`} tag="div" class="nd" />
						))}
					</el>
				) : null}
			</el>
			{v.caption ? <el key="cap" tag="div" class="wr-cap" text={v.caption} /> : null}
		</el>
	);
}

const MONTH_INITIALS = ["J", "F", "M", "A", "M", "J", "J", "A", "S", "O", "N", "D"];
const MONTH_SHORT = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
/** Group colours the stylesheet defines (`g0`–`g5`). */
const GROUP_COLORS = 6;

/** A card's visual as `el` nodes. */
function Visual(props: { visual: WrappedVisual }): JSXNode {
	const v = props.visual;
	switch (v.kind) {
		case "none":
		case "stars":
			return null;
		case "ring":
			return (
				<el tag="div" class="wr-ring">
					<el key="arc" tag="div" class={`wr-arc p${percent(v.value)}`} />
					<el key="lbl" tag="div" class="lbl" text={v.label} />
					<el key="cap" tag="div" class="cap" text={v.caption} />
				</el>
			);
		case "bars":
			return <Bars visual={v} />;
		case "books":
			return (
				<el tag="div" class="wr-books">
					{Array.from({ length: v.count }, (_, i) => (
						<el key={`b${i}`} tag="div" class={`wr-bk h${60 + Math.round(wobble(i) * 40)}`} />
					))}
				</el>
			);
		case "grid":
			return <Grid visual={v} />;
		case "line":
			return <Line visual={v} />;
		case "meters":
			return (
				<el tag="div" class="wr-meters">
					{v.rows.map((row, i) => (
						<el key={`m${i}`} tag="div" class="wr-m">
							<el key="l" tag="span" class="lab" text={row.label} />
							<el key="t" tag="div" class="trk">
								<el tag="div" class={`fil w${Math.max(row.value > 0 ? 2 : 0, percent(row.value))}`} />
							</el>
							<el key="v" tag="span" class="val" text={row.text} />
						</el>
					))}
				</el>
			);
		case "timeline":
			return <Timeline visual={v} />;
		case "list":
			return (
				<el tag="div" class={`wr-list${v.dense ? " dense" : ""}`}>
					{v.rows.map((row, i) => (
						<el key={`r${i}`} tag="div" class="wr-li">
							<el key="ld" tag="span" class="ld" text={row.lead} />
							{row.mark ? <el key="dt" tag="span" class="dt" /> : null}
							{row.mark ? <el key="mk" tag="span" class="mk" text={row.mark} /> : null}
							{row.text ? (
								<el
									key="tx"
									tag="span"
									class={`tx${row.quote ? " q" : ""}`}
									text={row.quote ? `“${row.text}”` : row.text}
								/>
							) : null}
						</el>
					))}
				</el>
			);
		case "receipt":
			return (
				<el tag="div" class="wr-rc">
					<el key="h" tag="div" class="rh" text={v.title} />
					{v.lines.map((line, i) => (
						<el key={`l${i}`} tag="div" class="rl">
							<el tag="span" text={line.label} />
							<el tag="span" text={line.value} />
						</el>
					))}
					<el key="t" tag="div" class="rt">
						<el tag="span" text={v.total.label} />
						<el tag="span" text={v.total.value} />
					</el>
					<el key="f" tag="div" class="rf" text={v.note} />
				</el>
			);
		case "token":
			if (v.style === "key") return <el tag="div" class="wr-key" text={v.label} />;
			return (
				<el tag="div" class="wr-jar">
					<el key="lid" tag="div" class="lid" />
					<el key="jl" tag="div" class="jl" text={v.label} />
					<el key="coins" tag="div" class="wr-coins">
						{Array.from({ length: v.label === "EMPTY" ? 0 : 14 }, (_, i) => (
							<el key={`c${i}`} tag="div" class="wr-coin" />
						))}
					</el>
				</el>
			);
		case "tree":
			return <Tree visual={v} />;
		case "eras":
			return (
				<el tag="div" class="wr-chart">
					<el key="legend" tag="div" class="wr-legend">
						{v.eras.map((era, i) => (
							<el key={`e${i}`} tag="span">
								<el tag="span" class={`wr-sw g${i % (GROUP_COLORS - 1)}`} />
								<el
									tag="span"
									text={`${era.label} · ${era.from === era.to ? MONTH_SHORT[era.from - 1] : `${MONTH_SHORT[era.from - 1]}–${MONTH_SHORT[era.to - 1]}`}`}
								/>
							</el>
						))}
					</el>
					<el key="months" tag="div" class="wr-eras">
						{v.months.map((era, m) => (
							<el
								key={`m${m}`}
								tag="div"
								class={`wr-em${era === null ? "" : ` g${era % (GROUP_COLORS - 1)}`}`}
								text={MONTH_INITIALS[m]}
							/>
						))}
					</el>
				</el>
			);
		case "dots": {
			const total = v.groups.reduce((a, g) => a + g.count, 0);
			const per = Math.max(1, Math.ceil(total / 240));
			return (
				<el tag="div" class="wr-chart">
					<el key="dots" tag="div" class="wr-dots">
						{v.groups.flatMap((g, gi) =>
							Array.from({ length: Math.ceil(g.count / per) }, (_, i) => (
								<el key={`d${gi}.${i}`} tag="div" class={`wr-d g${gi % GROUP_COLORS}`} />
							)),
						)}
					</el>
					<el key="legend" tag="div" class="wr-legend">
						{v.groups.map((g, gi) => (
							<el key={`g${gi}`} tag="span">
								<el tag="span" class={`wr-sw g${gi % GROUP_COLORS}`} />
								<el tag="span" text={`${g.label} ${g.count}`} />
							</el>
						))}
					</el>
				</el>
			);
		}
		case "summary":
			return (
				<el tag="div" class="wr-sum">
					{v.rows.map((row, i) => (
						<el key={`s${i}`} tag="div" class="wr-sr">
							<el tag="span" text={row.label} />
							<el tag="span" class="v" text={row.value} />
						</el>
					))}
				</el>
			);
	}
}

/** The hero's size class: long heroes step down so they fit the card. */
function heroSize(hero: string): string {
	return hero.length <= 8 ? "" : hero.length <= 11 ? " s" : " xs";
}

/** One card; `motion` is its animation class (`in fwd`, `out back`, or empty at rest); `starred` marks it ★. */
function Card(props: { card: WrappedCard; motion: string; starred: boolean }): JSXNode {
	const { card } = props;
	const stars = card.visual.kind === "stars" ? card.visual : undefined;
	const ord = props.starred ? `★ ${card.ord}`.trimEnd() : card.ord;
	return (
		<el tag="div" class={`wr-card ${card.category}${props.motion ? ` ${props.motion}` : ""}`}>
			{stars ? <el key="st" tag="div" class="wr-stars" /> : null}
			{stars ? <el key="st2" tag="div" class="wr-stars2" /> : null}
			{ord ? <el key="n" tag="div" class={props.starred ? "wr-n on" : "wr-n"} text={ord} /> : null}
			<el key="k" tag="div" class="wr-k" text={card.kicker} />
			<el key="big" tag="div" class={`wr-big${heroSize(card.hero)}`} text={card.hero} />
			{card.unit ? <el key="unit" tag="div" class="wr-unit" text={card.unit} /> : null}
			<el key="copy" tag="div" class="wr-copy" text={card.copy} />
			{stars ? (
				<el key="crack" tag="div" class="wr-viz">
					<el key="c1" tag="div" class="wr-copper" />
					<el key="sc" tag="div" class="wr-scroll">
						<el tag="span" class="wr-scroll-t" text={stars.scroller} />
					</el>
					<el key="c2" tag="div" class="wr-copper" />
				</el>
			) : (
				<el key="viz" tag="div" class="wr-viz">
					<Visual visual={card.visual} />
				</el>
			)}
			{card.foot ? <el key="foot" tag="div" class="wr-foot" text={card.foot} /> : null}
			{card.category === "outro" ? <el key="confetti" tag="div" class="wr-confetti" /> : null}
		</el>
	);
}

/** The presentation page: progress, the deck with its click halves, the keys. */
export function WrappedDeckView(props: { deck: WrappedDeck }): JSXNode {
	installWrappedStylesheet();
	const deck = props.deck;
	return (
		<el key="wrapped" tag="div" class={() => `wr${deck.paused() ? " paused" : ""}`} grow={1} min={{ h: 1 }}>
			{() => {
				const index = deck.index();
				const moving = deck.transition();
				const way = moving?.dir === -1 ? "back" : "fwd";
				const starred = deck.starred();
				const notice = deck.notice();
				const at = <el key="at" tag="span" text={`${index + 1} / ${deck.cards.length}`} />;
				return [
					<el key="bar" tag="div" class="wr-bar">
						{deck.cards.map((_, i) => (
							<el
								key={i === index ? `seg${i}.${index}` : `seg${i}`}
								tag="div"
								class={`wr-seg${i < index ? " done" : ""}`}
							>
								{i === index && index < deck.cards.length - 1 ? <el tag="div" class="wr-fill" /> : null}
							</el>
						))}
					</el>,
					<el key="deck" tag="div" class="wr-deck">
						{index < deck.cards.length - 1 ? <el key="under" tag="div" class="wr-under" /> : null}
						{moving && moving.from !== index ? (
							<Card
								key={`card${moving.from}`}
								card={deck.cards[moving.from]!}
								motion={`out ${way}`}
								starred={starred.has(deck.cards[moving.from]!.id)}
							/>
						) : null}
						<Card
							key={`card${index}`}
							card={deck.cards[index]!}
							motion={moving ? `in ${way}` : ""}
							starred={starred.has(deck.cards[index]!.id)}
						/>
						<el
							key="back"
							tag="div"
							class="wr-hit l"
							title="Back"
							actions={{ click: "prev" }}
							onAction={() => deck.prev()}
						/>
						<el
							key="next"
							tag="div"
							class="wr-hit r"
							title="Next"
							actions={{ click: "next" }}
							onAction={() => deck.next()}
						/>
					</el>,
					notice ? (
						<el key="say" tag="div" class="wr-hint">
							<el key="say" tag="span" class="on" text={notice} />
							{at}
						</el>
					) : (
						<el key="hint" tag="div" class="wr-hint">
							<el key="nav" tag="span" text="← → or click to step" />
							<el
								key="p"
								tag="span"
								class={deck.paused() ? "on" : ""}
								text={deck.paused() ? "p ▶ play" : "p ❚❚ pause"}
							/>
							<el
								key="m"
								tag="span"
								class={deck.muted() ? "on" : ""}
								text={deck.muted() ? "m ♪ unmute" : "m ♪ mute"}
							/>
							<el
								key="s"
								tag="span"
								class={starred.has(deck.card().id) ? "on" : ""}
								text={starred.has(deck.card().id) ? "s ★ unstar" : "s ☆ star"}
							/>
							<el key="g" tag="span" text={starred.size > 0 ? `g save ${starred.size} as gif` : "g save gif"} />
							<el key="v" tag="span" text="v save video" />
							<el key="esc" tag="span" text="esc close" />
							{at}
						</el>
					),
				];
			}}
		</el>
	);
}
