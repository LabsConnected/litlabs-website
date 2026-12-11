/**
 * AttachmentBar — the attachment indicator in the composer's hint row.
 *
 * It is deliberately ONE row and it lives in the existing hint slot (the
 * same line that shows COMMAND/CONTEXT), so attaching a file never grows
 * the frame or shifts the transcript. The composer already reserves that
 * row; this only decides what paints there.
 *
 * It answers: WHAT is attached and in what form (IMG/PDF/DOC/TXT), and how
 * to remove it. `/attach` with no argument prints the full list.
 */

import React from "react";
import { Box, Text } from "ink";
import { COLORS } from "./colors.js";
import type { PendingAttachment } from "./cockpit-store.js";

const KIND_LABEL: Record<PendingAttachment["kind"], string> = {
  image: "IMG",
  pdf: "PDF",
  docx: "DOC",
  text: "TXT",
  markdown: "MD",
  json: "JSON",
  csv: "CSV",
  unsupported: "BAD",
};

const KIND_COLOR: Record<PendingAttachment["kind"], string> = {
  image: COLORS.secondaryBright,
  pdf: COLORS.brandBright,
  docx: COLORS.brandBright,
  text: COLORS.secondary,
  markdown: COLORS.secondary,
  json: COLORS.secondary,
  csv: COLORS.secondary,
  unsupported: COLORS.gold,
};

/** Truncate a filename from the middle, keeping the extension visible. */
export function truncateName(name: string, max: number): string {
  if (name.length <= max) return name;
  const ext = name.includes(".") ? `.${name.split(".").pop()}` : "";
  const keep = Math.max(3, max - ext.length - 1);
  return `${name.slice(0, keep)}…${ext}`;
}

/**
 * The chips for one row: as many as fit, then "+N". Exported so the
 * behaviour is testable without rendering Ink.
 */
export function attachmentChips(
  attachments: readonly PendingAttachment[],
  columns: number,
): { shown: PendingAttachment[]; overflow: number; nameMax: number } {
  const budget = Math.max(16, columns - 26); // count + /detach hint
  const shown: PendingAttachment[] = [];
  let used = 0;
  for (const attachment of attachments) {
    const label = KIND_LABEL[attachment.kind] ?? "FILE";
    const cost = label.length + 6; // label + gap + ellipsis room
    if (shown.length > 0 && used + cost > budget) break;
    shown.push(attachment);
    used += cost + Math.min(12, attachment.name.length);
  }
  const nameMax = Math.max(8, Math.floor((budget - used) / Math.max(1, shown.length)) + 12);
  return { shown, overflow: attachments.length - shown.length, nameMax };
}

export function AttachmentBar({
  attachments,
  columns,
}: {
  attachments: readonly PendingAttachment[];
  columns: number;
}): React.ReactElement | null {
  if (attachments.length === 0) return null;
  const { shown, overflow, nameMax } = attachmentChips(attachments, columns);

  return (
    <Box>
      <Text color={COLORS.brandBright} bold>ATTACHED </Text>
      <Text color={COLORS.secondary}>{attachments.length}</Text>
      {shown.map((attachment) => (
        <React.Fragment key={attachment.path}>
          <Text color={COLORS.secondaryDim}> · </Text>
          <Text color={KIND_COLOR[attachment.kind]} bold>{KIND_LABEL[attachment.kind]}</Text>
          <Text color={COLORS.text}> {truncateName(attachment.name, nameMax)}</Text>
        </React.Fragment>
      ))}
      {overflow > 0 && <Text color={COLORS.secondaryDim}> +{overflow}</Text>}
      {columns >= 72 && <Text color={COLORS.secondaryDim}>  /detach &lt;n|all&gt;</Text>}
    </Box>
  );
}
