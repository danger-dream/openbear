<script setup>
import {useId} from "vue";

defineProps({restart: Boolean});
const id = useId();
</script>

<template>
	<svg viewBox="0 0 204 128" aria-hidden="true" focusable="false">
		<g stroke="currentColor" fill="none" opacity=".43" transform="rotate(-13 100 67)">
			<ellipse cx="101" cy="67" rx="94" ry="35" stroke-dasharray="2 5"/>
			<ellipse cx="101" cy="67" rx="80" ry="28" opacity=".68"/>
			<circle cx="27" cy="78" r="3.2" fill="var(--ob-surface)"/>
			<circle cx="166" cy="51" r="3.5" fill="var(--pi-swatch)"/>
		</g>
		<g v-if="restart">
			<defs>
				<linearGradient :id="`${id}-edge`">
					<stop stop-color="#ffdf9e"/><stop offset=".5" stop-color="#ffcd73"/>
					<stop offset=".52" stop-color="#e79432"/><stop offset="1" stop-color="#fbbf62"/>
				</linearGradient>
				<linearGradient :id="`${id}-cap`" x1="0" y1="0" x2=".72" y2="1">
					<stop stop-color="#fffefa"/><stop offset="1" stop-color="#ffe6ac"/>
				</linearGradient>
			</defs>
			<ellipse cx="112" cy="106" rx="45" ry="9" fill="#bb641e" opacity=".12"/>
			<g v-for="y in [67,48,29]" :key="y" :transform="`translate(66 ${y})`" stroke="#a86628" stroke-width="1.05" stroke-linejoin="round">
				<path d="M2 17v13q0 4 5 6l33 13q5 2 10 0l31-14q5-2 5-6V16" :fill="`url(#${id}-edge)`"/>
				<path d="M45 36v14" opacity=".33"/>
				<path d="m5 14 32-13q6-2.6 13 0l32 12q9 3 0 7L50 34q-5 2-10 0L6 21Q-2 17 5 14Z" :fill="y === 29 ? `url(#${id}-cap)` : '#ffe2ac'"/>
				<path d="m5 21 35 14q5 2 10 0l32-14" stroke="#fff6e0"/>
				<path d="m11 28 15 6" stroke-width="3.5" stroke-linecap="round" stroke="#80451e"/>
				<path d="m11 28 7 2.8" stroke-width="1.8" stroke-linecap="round" stroke="#ffedb9"/>
				<path d="M60 34v5m5-7v5m5-7v5m5-7v5" stroke="#945321" stroke-width="1.8" stroke-linecap="round"/>
				<circle cx="34" cy="37" r="2.4" fill="#f1fff2" stroke="#774316"/>
			</g>
			<g fill="#a45d20" transform="translate(109 46) scale(1 .5)">
				<circle cx="-10" cy="-9" r="6"/><circle cx="10" cy="-9" r="6"/><ellipse rx="14" ry="13"/>
				<ellipse cy="3" rx="9" ry="7" fill="#fff0c9"/><circle cx="-5" cy="1" r="1.9"/><circle cx="5" cy="1" r="1.9"/>
			</g>
			<g transform="translate(62 64) rotate(-12)">
				<circle r="20" fill="#fff6de" stroke="#bd7227"/><circle r="16.5" fill="#f9a332"/>
				<path d="M-10-1a10 10 0 1 1 3 8m-3-14v7h7" stroke="#744116" stroke-width="3" fill="none" stroke-linejoin="round" stroke-linecap="round"/>
			</g>
		</g>
		<g v-else stroke-width="1.4" stroke="currentColor">
			<g transform="translate(62 16) rotate(11 40 45)">
				<rect x="-7" y="7" width="72" height="86" rx="8" opacity=".4" fill="var(--pi-tint)"/>
				<rect width="72" height="86" rx="8" fill="var(--ob-surface)"/>
				<rect x="21" y="-4" width="30" height="11" rx="4" fill="var(--pi-swatch)"/>
				<g v-for="i in 3" :key="i" :transform="`translate(12 ${20*i})`">
					<rect y="-1" width="11" height="11" rx="3" fill="var(--pi-tint)"/>
					<path :d="`M17 2h30M17 8h${13+5*i}`" opacity=".5" stroke-linecap="round"/>
					<path v-if="i !== 2" d="M2 4l3 3 6-8" fill="none" stroke-width="2"/>
				</g>
			</g>
			<g transform="translate(132 41) rotate(29)" stroke-linejoin="round" stroke-width="1.5">
				<path d="M0 0Q0-5 6-5t6 5v58L6 70 0 58Z" fill="var(--pi-swatch)"/>
				<path d="M0 57h12L6 69Z" fill="var(--ob-surface)"/><path d="M0 6h12M6 60v6M4 10v42"/>
			</g>
		</g>
		<g fill="var(--pi-swatch)" stroke="currentColor" stroke-width=".65">
			<path d="m50 19 2.2 6.8L59 28l-6.8 2.2L50 37l-2.2-6.8L41 28l6.8-2.2ZM163 73l2 5 5 2-5 2-2 5-2-5-5-2 5-2Z"/>
			<circle cx="162" cy="24" r="2.1"/><circle cx="41" cy="97" r="1.7"/>
		</g>
	</svg>
</template>
