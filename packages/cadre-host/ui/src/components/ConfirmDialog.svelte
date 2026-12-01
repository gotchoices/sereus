<script lang="ts">
	import type { Snippet } from 'svelte';

	interface Props {
		open: boolean;
		title: string;
		message: string;
		/** Extra advisory line, rendered as a warning block below the message. */
		note?: string;
		/** Extra controls the caller owns (e.g. an option checkbox), shown above the buttons. */
		children?: Snippet;
		confirmLabel?: string;
		cancelLabel?: string;
		danger?: boolean;
		onConfirm: () => void | Promise<void>;
		onCancel: () => void;
	}

	const {
		open,
		title,
		message,
		note,
		children,
		confirmLabel = 'Confirm',
		cancelLabel = 'Cancel',
		danger = false,
		onConfirm,
		onCancel,
	}: Props = $props();

	let pending = $state(false);
	let dialog: HTMLDivElement | undefined = $state();

	/**
	 * Focus moves into the dialog when it opens (its safe choice, Cancel) and back to where it was
	 * when it closes, so Escape and the keyboard work without a click first.
	 */
	$effect(() => {
		if (!open || !dialog) return;
		const before = document.activeElement instanceof HTMLElement ? document.activeElement : null;
		dialog.querySelector<HTMLButtonElement>('button')?.focus();
		return () => before?.focus();
	});

	async function handleConfirm(): Promise<void> {
		if (pending) return;
		pending = true;
		try {
			await onConfirm();
		} finally {
			pending = false;
		}
	}

	function onKey(event: KeyboardEvent): void {
		if (event.key === 'Escape') {
			onCancel();
			return;
		}
		// Keep Tab inside the dialog while it is open.
		if (event.key !== 'Tab' || !dialog) return;
		const focusable = [...dialog.querySelectorAll<HTMLElement>('button, input, select, textarea, a[href]')]
			.filter((el) => !el.hasAttribute('disabled'));
		if (focusable.length === 0) return;
		const first = focusable[0]!;
		const last = focusable[focusable.length - 1]!;
		if (event.shiftKey && document.activeElement === first) {
			event.preventDefault();
			last.focus();
		} else if (!event.shiftKey && document.activeElement === last) {
			event.preventDefault();
			first.focus();
		}
	}
</script>

{#if open}
	<div class="backdrop" role="presentation" onclick={onCancel}></div>
	<div
		class="dialog"
		role="dialog"
		aria-modal="true"
		aria-labelledby="confirm-title"
		tabindex="-1"
		bind:this={dialog}
		onkeydown={onKey}
	>
		<h3 id="confirm-title">{title}</h3>
		<p class="muted">{message}</p>
		{#if note}
			<p class="note">⚠ {note}</p>
		{/if}
		{@render children?.()}
		<div class="actions">
			<button onclick={onCancel} disabled={pending}>{cancelLabel}</button>
			<button
				class={danger ? 'danger' : 'primary'}
				onclick={handleConfirm}
				disabled={pending}
			>{pending ? 'Working…' : confirmLabel}</button>
		</div>
	</div>
{/if}

<style>
	.backdrop {
		position: fixed;
		inset: 0;
		background: rgba(15, 17, 22, 0.45);
		z-index: 1000;
	}
	.dialog {
		position: fixed;
		top: 50%;
		left: 50%;
		transform: translate(-50%, -50%);
		background: var(--color-surface);
		border: 1px solid var(--color-border);
		border-radius: var(--radius-lg);
		box-shadow: var(--shadow-lg);
		padding: var(--space-5);
		min-width: min(24rem, calc(100vw - 2rem));
		/* Caps growth so a long node id wraps instead of widening the dialog. */
		max-width: min(32rem, calc(100vw - 2rem));
		overflow-wrap: anywhere;
		z-index: 1010;
	}
	.note {
		background: var(--color-warn-bg);
		color: var(--color-warn);
		border-radius: var(--radius);
		padding: var(--space-2) var(--space-3);
		font-size: 0.9rem;
	}
	.actions {
		display: flex;
		justify-content: flex-end;
		gap: 0.5rem;
		margin-top: var(--space-4);
	}
</style>
