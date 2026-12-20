/** Match the DSH ToolRow layout around the shared client primitives. */
export const TOOL_STYLES = `
.codebridge-tool {
  display: flex;
  flex-direction: column;
  min-width: 0;
}

.codebridge-tool__title {
  font-weight: 400;
}

.codebridge-tool__sep {
  flex: none;
  width: 2px;
  height: 2px;
  border-radius: 1px;
  margin: 0 8px;
  background: var(--dsw-alias-label-caption);
}

.codebridge-tool__summary {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: var(--dsh-content-font-size-secondary, 13px);
  line-height: calc(24px + var(--dsh-content-font-delta, 0px));
}

.codebridge-tool__summary[data-error],
.codebridge-tool__state[data-error],
.codebridge-tool__text[data-error] {
  color: var(--dsw-alias-state-error-primary);
}

.codebridge-tool__state {
  font-size: var(--dsh-content-font-size-secondary, 13px);
  line-height: calc(24px + var(--dsh-content-font-delta, 0px));
  color: var(--dsw-alias-label-tertiary);
}

.codebridge-tool__body {
  display: flex;
  flex-direction: column;
  min-width: 0;
}

.codebridge-tool__format-note {
  margin: 4px 0 4px 4px;
  font: var(--dsw-font-markdown-code-block-small);
  color: var(--dsw-alias-label-caption);
}

.codebridge-tool__code-scroll {
  max-height: 260px;
  overflow-y: auto;
}

.codebridge-tool__code {
  margin: 4px 0 4px 4px;
}

.codebridge-tool__io {
  display: grid;
  grid-template-columns: max-content minmax(0, 1fr);
  column-gap: 14px;
  margin: 4px 0 4px 4px;
  border: 0.5px solid var(--dsw-alias-border-l1);
  border-radius: var(--dsw-radius-lg);
  background: var(--dsw-alias-markdown-code-block);
  font: var(--dsw-font-markdown-code-block-small);
}

.codebridge-tool__io-section {
  display: grid;
  grid-column: 1 / -1;
  grid-template-columns: subgrid;
  align-items: baseline;
  padding: 12px 16px;
  max-height: 150px;
  overflow-y: auto;
}

.codebridge-tool__io-section::-webkit-scrollbar-thumb {
  border: 2px solid transparent;
  background-clip: padding-box;
  border-radius: var(--dsw-radius-sm);
}

.codebridge-tool__io-section::-webkit-scrollbar-track {
  margin: 6px 0;
}

.codebridge-tool__io-label {
  position: sticky;
  top: 0;
  align-self: start;
  color: var(--dsw-alias-label-caption);
}

.codebridge-tool__io-divider {
  grid-column: 1 / -1;
  height: 0.5px;
  background: var(--dsw-alias-border-l2);
}

.codebridge-tool__output {
  grid-column: 1 / -1;
  min-width: 0;
  padding: 8px 16px 12px;
}

.codebridge-tool__actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px 8px;
  margin-bottom: 4px;
  color: var(--dsw-alias-label-caption);
}

.codebridge-tool__actions span { margin-right: auto; }

.codebridge-tool__output button {
  background: transparent;
  border: 0;
  border-radius: var(--dsw-radius-sm);
  color: var(--dsw-alias-label-secondary);
  cursor: pointer;
  font: inherit;
  padding: 3px 6px;
}

.codebridge-tool__output button:is(:hover, :focus-visible) {
  background: var(--dsw-alias-interactive-bg-hover);
}

.codebridge-tool__viewport { overflow: auto; }

.codebridge-tool__output .codebridge-tool__thumbnail {
  display: block;
  max-width: 100%;
  margin-block: 4px;
  padding: 0;
  cursor: zoom-in;
}

.codebridge-tool__thumbnail img {
  display: block;
  max-width: 100%;
  max-height: 116px;
  border-radius: inherit;
}

.codebridge-tool__text {
  min-width: 0;
  white-space: pre-wrap;
  word-break: break-word;
  color: var(--dsw-alias-label-secondary);
}

`
