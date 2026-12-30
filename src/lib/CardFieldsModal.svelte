<script>
  import { app, setCardField, resetCardFields, closeCardFieldsModal } from "./store.svelte.js";
  import { CARD_FIELD_DEFS } from "./cardFields.js";
  import { t } from "./i18n.js";
  import Modal from "./Modal.svelte";
  import Button from "./Button.svelte";
</script>

<Modal title={t("cardDisplay")} onclose={closeCardFieldsModal} class="card-fields-modal">
  <p class="cf-hint">{t("cardDisplayHint")}</p>
  <div class="cf-list" role="group" aria-label={t("cardDisplay")}>
    {#each CARD_FIELD_DEFS as item (item.key)}
      <label class="cf-row">
        <input
          type="checkbox"
          checked={app.cardFields[item.key]}
          data-field-key={item.key}
          onchange={(e) => setCardField(item.key, e.currentTarget.checked)}
        />
        <span>{t(item.labelKey)}</span>
      </label>
    {/each}
  </div>
  <div class="cf-actions">
    <Button onclick={resetCardFields}>{t("restoreDefault")}</Button>
    <Button variant="primary" onclick={closeCardFieldsModal}>{t("close")}</Button>
  </div>
</Modal>

<style>
  .cf-hint { margin: 0 0 12px; font-size: 12px; line-height: 1.5; opacity: 0.65; }
  .cf-list { display: flex; flex-direction: column; gap: 2px; }
  .cf-row {
    display: flex; align-items: center; gap: 10px;
    padding: 8px 10px; border-radius: var(--radius-md, 6px);
    cursor: pointer; font-size: 13px;
  }
  .cf-row:hover { background: color-mix(in srgb, var(--color-primary, #2563eb) 8%, transparent); }
  .cf-row input[type="checkbox"] {
    width: 15px; height: 15px; margin: 0; cursor: pointer;
    accent-color: var(--color-primary, #2563eb);
  }
  .cf-actions { display: flex; justify-content: space-between; align-items: center; margin-top: 16px; }
</style>
