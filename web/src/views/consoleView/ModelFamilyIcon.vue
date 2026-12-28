<script setup>
defineProps({
	family: { type: String, default: "other" },
});
</script>

<template>
	<span v-if="family === 'other'" class="model-family-icon is-other" aria-hidden="true">
		<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
			<path d="M12 3l8 4.5v9L12 21l-8-4.5v-9L12 3z" />
			<path d="M12 12l8-4.5M12 12v9M12 12L4 7.5" />
		</svg>
	</span>
	<span v-else class="model-family-icon" aria-hidden="true">
		<svg v-if="family === 'openai'" viewBox="0 0 24 24" fill="currentColor">
			<path d="M22.28 9.82a5.98 5.98 0 0 0-.52-4.91 6.05 6.05 0 0 0-6.51-2.9A6.07 6.07 0 0 0 4.98 4.18a5.98 5.98 0 0 0-4 2.9 6.05 6.05 0 0 0 .74 7.1 5.98 5.98 0 0 0 .51 4.91 6.05 6.05 0 0 0 6.51 2.9A5.98 5.98 0 0 0 13.26 24a6.06 6.06 0 0 0 5.77-4.2 5.99 5.99 0 0 0 4-2.9 6.06 6.06 0 0 0-.75-7.08Zm-9.02 12.6a4.48 4.48 0 0 1-2.88-1.04l.14-.08 4.78-2.76a.8.8 0 0 0 .39-.68v-6.74l2.02 1.17a.07.07 0 0 1 .04.05v5.58a4.5 4.5 0 0 1-4.49 4.5Zm-9.66-4.13a4.47 4.47 0 0 1-.53-3.01l.14.08 4.78 2.76a.77.77 0 0 0 .78 0l5.84-3.37v2.33a.08.08 0 0 1-.03.06L9.74 20a4.5 4.5 0 0 1-6.14-1.65ZM2.34 7.9a4.49 4.49 0 0 1 2.37-1.97V11.6a.77.77 0 0 0 .39.68l5.81 3.35-2.02 1.17a.08.08 0 0 1-.07 0l-4.83-2.79A4.5 4.5 0 0 1 2.34 7.9Zm16.6 3.86L13.1 8.36l2.02-1.16a.08.08 0 0 1 .07 0l4.83 2.79a4.49 4.49 0 0 1-.68 8.1v-5.68a.79.79 0 0 0-.4-.65Zm2.01-3.02-.14-.09-4.77-2.78a.78.78 0 0 0-.79 0L9.41 9.23V6.9a.07.07 0 0 1 .03-.06l4.83-2.79a4.5 4.5 0 0 1 6.68 4.66ZM8.31 12.86l-2.02-1.16a.08.08 0 0 1-.04-.06V6.07a4.5 4.5 0 0 1 7.38-3.45l-.14.08-4.78 2.76a.8.8 0 0 0-.39.68Zm1.1-2.37 2.6-1.5 2.6 1.5v3l-2.6 1.5-2.6-1.5Z" />
		</svg>
		<svg v-else-if="family === 'anthropic'" viewBox="0 0 24 24" fill="none" stroke="#d97757" stroke-width="2" stroke-linecap="round">
			<path d="M12 3.5v17M4.6 7.8l14.8 8.4M19.4 7.8L4.6 16.2M7.8 4.6l8.4 14.8M16.2 4.6l-8.4 14.8" />
		</svg>
		<svg v-else-if="family === 'gemini'" viewBox="0 0 24 24" fill="none">
			<path d="M12 2.5C12.9 7.8 16.2 11.1 21.5 12C16.2 12.9 12.9 16.2 12 21.5C11.1 16.2 7.8 12.9 2.5 12C7.8 11.1 11.1 7.8 12 2.5Z" fill="#4f86f7" />
		</svg>
		<svg v-else-if="family === 'deepseek'" viewBox="0 0 24 24" fill="none" stroke="#4d6bfe" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
			<path d="M4.5 13.5c1-4.2 4.3-7 8.4-7 3.7 0 6.1 2.2 6.6 5.2-1.8 1.5-3.8 2.3-6.4 2.3-2.1 0-3.7-.6-5.2-1.4" />
			<path d="M6 16.8c2.2 1.2 4.8 1.7 7.5 1.2 2.6-.5 4.8-2 6-4.1" />
			<circle cx="13.8" cy="10.2" r="1" fill="#4d6bfe" stroke="none" />
		</svg>
		<svg v-else-if="family === 'glm'" viewBox="0 0 24 24" fill="none" stroke="#3b82f6" stroke-width="1.95" stroke-linecap="round" stroke-linejoin="round">
			<path d="M5 7h10l-9 10h13" />
			<circle cx="18.5" cy="7" r="1.5" fill="#3b82f6" stroke="none" />
		</svg>
		<svg v-else-if="family === 'grok'" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round">
			<path d="M5 19L19 5" />
			<path d="M9.5 6.5A6.5 6.5 0 1 0 17.5 14.5" />
		</svg>
		<svg v-else-if="family === 'qwen'" viewBox="0 0 24 24" fill="none" stroke="#6366f1" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round">
			<polygon points="12 3 20 7.5 20 16.5 12 21 4 16.5 4 7.5" />
			<circle cx="12" cy="12" r="2.8" />
		</svg>
		<svg v-else-if="family === 'kimi'" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">
			<path d="M7 5v14M16.5 5L9 12l7.5 7" />
			<circle cx="17.5" cy="6.5" r="1.3" fill="currentColor" stroke="none" />
		</svg>
	</span>
</template>

<style scoped>
.model-family-icon {
	width: 16px;
	height: 16px;
	flex: 0 0 auto;
	display: inline-flex;
	align-items: center;
	justify-content: center;
	color: var(--ob-text-strong);
}
.model-family-icon svg {
	width: 15.5px;
	height: 15.5px;
	display: block;
}
.model-family-icon.is-other {
	border-radius: 5px;
	background: var(--ob-surface-soft);
	color: var(--ob-text-muted);
}
.model-family-icon.is-other svg {
	width: 11.5px;
	height: 11.5px;
}
</style>
