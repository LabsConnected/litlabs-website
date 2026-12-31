import { describe, it, expect, vi } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { ApprovalCard } from "./ApprovalCard";

const baseApproval = {
  toolId: "edit_file",
  reason: "File modification requires approval",
};

describe("ApprovalCard", () => {
  it("renders the tool summary and reason", () => {
    render(<ApprovalCard approval={baseApproval} />);
    expect(screen.getByTestId("approval-card")).toBeTruthy();
    // FR-091: plain-words label, never the raw tool id
    expect(screen.getByText("Editing file")).toBeTruthy();
    expect(screen.queryByText("edit_file")).toBeNull();
    expect(screen.getByText("File modification requires approval")).toBeTruthy();
    expect(screen.getByText("Approval required")).toBeTruthy();
  });

  it("calls onResolve with 'approved' when Approve is clicked", () => {
    const onResolve = vi.fn();
    render(<ApprovalCard approval={baseApproval} onResolve={onResolve} />);
    fireEvent.click(screen.getByTestId("approval-approve"));
    expect(onResolve).toHaveBeenCalledTimes(1);
    expect(onResolve).toHaveBeenCalledWith("approved");
  });

  it("calls onResolve with 'rejected' when Deny is clicked", () => {
    const onResolve = vi.fn();
    render(<ApprovalCard approval={baseApproval} onResolve={onResolve} />);
    fireEvent.click(screen.getByTestId("approval-deny"));
    expect(onResolve).toHaveBeenCalledTimes(1);
    expect(onResolve).toHaveBeenCalledWith("rejected");
  });

  it("shows the Edit button only when onEdit is provided", () => {
    const onResolve = vi.fn();
    const { rerender } = render(
      <ApprovalCard approval={baseApproval} onResolve={onResolve} />
    );
    expect(screen.queryByTestId("approval-edit")).toBeNull();

    const onEdit = vi.fn();
    rerender(
      <ApprovalCard
        approval={baseApproval}
        onResolve={onResolve}
        onEdit={onEdit}
      />
    );
    fireEvent.click(screen.getByTestId("approval-edit"));
    expect(onEdit).toHaveBeenCalledTimes(1);
  });

  it("renders no buttons and shows the auto-approved line when autoApproved", () => {
    const onResolve = vi.fn();
    render(
      <ApprovalCard
        approval={baseApproval}
        onResolve={onResolve}
        autoApproved
      />
    );
    expect(screen.queryByTestId("approval-approve")).toBeNull();
    expect(screen.queryByTestId("approval-deny")).toBeNull();
    expect(screen.getByText("Auto-approved in AUTO mode")).toBeTruthy();
  });

  it("uses the deploy title and emphasis when isDeploy", () => {
    render(<ApprovalCard approval={baseApproval} isDeploy />);
    expect(screen.getByText("Deploy approval — always requires you")).toBeTruthy();
    expect(screen.queryByText("Approval required")).toBeNull();
  });

  it("shows the affected-files count when derivable from inputs", () => {
    render(
      <ApprovalCard
        approval={{
          ...baseApproval,
          inputs: { files: ["src/a.ts", "src/b.ts", "src/c.ts"] },
        }}
      />
    );
    expect(screen.getByText("· 3 files affected")).toBeTruthy();
  });

  it("uses the singular form for one file", () => {
    render(
      <ApprovalCard
        approval={{ ...baseApproval, inputs: { file: "src/a.ts" } }}
      />
    );
    expect(screen.getByText("· 1 file affected")).toBeTruthy();
  });

  it("omits the affected-files line when inputs carry no file info", () => {
    render(
      <ApprovalCard
        approval={{ ...baseApproval, inputs: { query: "hello" } }}
      />
    );
    expect(screen.queryByText(/files? affected/)).toBeNull();
  });

  it("shows the truncated pausedRunId when present", () => {
    render(
      <ApprovalCard
        approval={{ ...baseApproval, pausedRunId: "a1b2c3d4e5f6g7h8" }}
      />
    );
    expect(screen.getByText("run a1b2c3d4")).toBeTruthy();
  });

  it("renders no buttons when onResolve is not provided", () => {
    render(<ApprovalCard approval={baseApproval} />);
    expect(screen.queryByTestId("approval-approve")).toBeNull();
    expect(screen.queryByTestId("approval-deny")).toBeNull();
  });
});

describe("ApprovalCard — approval lifecycle phases", () => {
  it("disables Approve/Deny and shows submitting state while the POST is in flight", () => {
    const onResolve = vi.fn();
    render(
      <ApprovalCard approval={baseApproval} onResolve={onResolve} phase="submitting" />
    );
    expect(screen.getByTestId("approval-status").textContent).toContain("Submitting");
    expect(screen.getByTestId("approval-approve")).toHaveProperty("disabled", true);
    expect(screen.getByTestId("approval-deny")).toHaveProperty("disabled", true);
    // The card is still mounted — nothing silently cleared.
    expect(screen.getByTestId("approval-card")).toBeTruthy();
  });

  it("shows the executing state while the resumed run is running", () => {
    const onResolve = vi.fn();
    render(
      <ApprovalCard approval={baseApproval} onResolve={onResolve} phase="executing" />
    );
    expect(screen.getByTestId("approval-status").textContent).toContain("running");
    expect(screen.getByTestId("approval-card")).toBeTruthy();
  });

  it("shows the backend error and a Retry button on failure — never a silent clear", () => {
    const onRetry = vi.fn();
    const onResolve = vi.fn();
    render(
      <ApprovalCard
        approval={baseApproval}
        onResolve={onResolve}
        phase="failed"
        error="Resume worker crashed"
        onRetry={onRetry}
      />
    );
    const err = screen.getByTestId("approval-error");
    expect(err.textContent).toContain("Resume worker crashed");
    // The decision buttons are gone — the gate was consumed; Retry is the path.
    expect(screen.queryByTestId("approval-approve")).toBeNull();
    expect(screen.queryByTestId("approval-deny")).toBeNull();
    fireEvent.click(screen.getByTestId("approval-retry"));
    expect(onRetry).toHaveBeenCalledTimes(1);
    expect(onResolve).not.toHaveBeenCalled();
  });

  it("omits the Retry button when the failure is not retryable", () => {
    render(
      <ApprovalCard
        approval={baseApproval}
        phase="failed"
        error="This approval expired before it could be resumed."
        retryable={false}
        onRetry={vi.fn()}
      />
    );
    expect(screen.getByTestId("approval-error")).toBeTruthy();
    expect(screen.queryByTestId("approval-retry")).toBeNull();
    expect(screen.getByText("This approval can no longer be retried.")).toBeTruthy();
  });

  it("keeps the default idle rendering unchanged", () => {
    const onResolve = vi.fn();
    render(<ApprovalCard approval={baseApproval} onResolve={onResolve} />);
    expect(screen.getByTestId("approval-approve")).toHaveProperty("disabled", false);
    expect(screen.queryByTestId("approval-status")).toBeNull();
    expect(screen.queryByTestId("approval-error")).toBeNull();
  });
});

describe("ApprovalCard — mode pill", () => {
  it("renders the ACT pill in lime when mode is act", () => {
    render(<ApprovalCard approval={baseApproval} mode="act" />);
    const pill = screen.getByTestId("approval-mode");
    expect(pill.textContent).toBe("Act");
    expect(pill.className).toContain("text-accent");
  });

  it("renders Plan and Auto pills for the other modes", () => {
    const { rerender } = render(<ApprovalCard approval={baseApproval} mode="plan" />);
    expect(screen.getByTestId("approval-mode").textContent).toBe("Plan");
    rerender(<ApprovalCard approval={baseApproval} mode="auto" />);
    expect(screen.getByTestId("approval-mode").textContent).toBe("Auto");
  });

  it("renders no pill when mode is absent — never guesses", () => {
    render(<ApprovalCard approval={baseApproval} />);
    expect(screen.queryByTestId("approval-mode")).toBeNull();
  });
});

describe("ApprovalCard — image request preview", () => {
  const imageApproval = {
    toolId: "image.generate",
    reason: "Image generation requires approval",
    inputs: { prompt: "a golden retriever getting groomed, photorealistic", size: "16:9" },
  };

  it("shows the prompt and params instead of faked pixels", () => {
    render(<ApprovalCard approval={imageApproval} onResolve={vi.fn()} />);
    expect(screen.getByTestId("approval-image-request")).toBeTruthy();
    expect(screen.getByTestId("approval-image-prompt").textContent).toContain(
      "a golden retriever getting groomed"
    );
    expect(screen.getByText("size: 16:9")).toBeTruthy();
    // Honest empty state — no <img> without a real image.
    expect(screen.queryByTestId("approval-image-thumbnail")).toBeNull();
    expect(screen.getByText(/No image generated yet/)).toBeTruthy();
  });

  it("renders a real attached image as a thumbnail, labeled as attached", () => {
    render(
      <ApprovalCard
        approval={{
          ...imageApproval,
          inputs: {
            ...imageApproval.inputs,
            referenceImageUrl: "https://example.com/dog.png",
          },
        }}
        onResolve={vi.fn()}
      />
    );
    const img = screen.getByTestId("approval-image-thumbnail");
    expect(img).toHaveProperty("src", "https://example.com/dog.png");
    expect(screen.getByText(/came with the request, not generated/)).toBeTruthy();
    // The prompt still shows alongside the attachment, and the
    // "not generated yet" line is suppressed — there IS an image.
    expect(screen.getByTestId("approval-image-prompt").textContent).toContain(
      "a golden retriever getting groomed"
    );
    expect(screen.queryByText(/No image generated yet/)).toBeNull();
  });

  it("does not render the image block for non-image tools", () => {
    render(
      <ApprovalCard
        approval={{ ...baseApproval, inputs: { prompt: "not an image tool" } }}
        onResolve={vi.fn()}
      />
    );
    expect(screen.queryByTestId("approval-image-request")).toBeNull();
  });

  it("omits the prompt line when inputs carry no prompt", () => {
    render(
      <ApprovalCard
        approval={{ toolId: "image.generate", reason: "r", inputs: { size: "1:1" } }}
        onResolve={vi.fn()}
      />
    );
    expect(screen.getByTestId("approval-image-request")).toBeTruthy();
    expect(screen.queryByTestId("approval-image-prompt")).toBeNull();
    expect(screen.getByText(/No image generated yet/)).toBeTruthy();
  });
});

describe("ApprovalCard — request details: WHAT is being approved (approve-in-chat)", () => {
  // Larry, 2026-11-11: four image.stock gates in one run were
  // indistinguishable because the card showed only the tool name. The
  // paused-run inputs carry the subject (image.stock: { projectId, query })
  // — the card must render it for every tool, not just image.generate.
  it("shows the image.stock subject (query) from the paused-run inputs", () => {
    render(
      <ApprovalCard
        approval={{
          toolId: "image.stock",
          reason: "Mutation requires approval in ACT mode",
          pausedRunId: "eedea9cb-0000-4000-8000-000000000001",
          inputs: { projectId: "proj-1", query: "people enjoying food in a food court" },
        }}
        onResolve={vi.fn()}
      />
    );
    expect(screen.getByTestId("approval-request-details")).toBeTruthy();
    expect(screen.getByText(/people enjoying food in a food court/)).toBeTruthy();
  });

  it("two image.stock gates with different queries are distinguishable", () => {
    const { unmount } = render(
      <ApprovalCard
        approval={{
          toolId: "image.stock",
          reason: "Mutation requires approval in ACT mode",
          inputs: { projectId: "proj-1", query: "chef grilling burgers closeup" },
        }}
        onResolve={vi.fn()}
      />
    );
    expect(screen.getByText(/chef grilling burgers closeup/)).toBeTruthy();
    expect(screen.queryByText(/families at picnic tables/)).toBeNull();
    unmount();
    render(
      <ApprovalCard
        approval={{
          toolId: "image.stock",
          reason: "Mutation requires approval in ACT mode",
          inputs: { projectId: "proj-1", query: "families at picnic tables" },
        }}
        onResolve={vi.fn()}
      />
    );
    expect(screen.getByText(/families at picnic tables/)).toBeTruthy();
  });

  it("never renders internal ids or credential-shaped values from inputs", () => {
    render(
      <ApprovalCard
        approval={{
          toolId: "image.stock",
          reason: "Mutation requires approval in ACT mode",
          inputs: {
            projectId: "proj-secret-id",
            conversationId: "conv-secret-id",
            apiKey: "sk-should-not-render",
            query: "cats on a porch",
          },
        }}
        onResolve={vi.fn()}
      />
    );
    expect(screen.getByText(/cats on a porch/)).toBeTruthy();
    expect(screen.queryByText(/proj-secret-id/)).toBeNull();
    expect(screen.queryByText(/conv-secret-id/)).toBeNull();
    expect(screen.queryByText(/sk-should-not-render/)).toBeNull();
  });

  it("shows short scalar params as chips for non-image tools", () => {
    render(
      <ApprovalCard
        approval={{
          toolId: "image.stock",
          reason: "Mutation requires approval in ACT mode",
          inputs: { projectId: "proj-1", query: "coffee beans roast", provider: "pollinations" },
        }}
        onResolve={vi.fn()}
      />
    );
    expect(screen.getByText(/provider: pollinations/)).toBeTruthy();
  });

  it("renders the compose sections row as a plain row, not a chip (Larry, 2026-12-18)", () => {
    // The sections value is ~200 chars; rendered as a rounded-full bold
    // chip it wrapped into a giant multi-line block that read as huge
    // text. It now renders as a plain wrapped row; scalar params stay
    // chips at the smaller semibold size.
    render(
      <ApprovalCard
        approval={{
          toolId: "site.compose",
          reason: "Build requires approval in ACT mode",
          inputs: {
            title: "Spring Lake Dog Grooming",
            theme: "dark",
            accentHue: 150,
            sections: [
              { kind: "services", heading: "Services" },
              { kind: "gallery", heading: "Happy guests" },
              { kind: "booking", heading: "Book a visit" },
              { kind: "footer", text: "Spring Lake Dog Grooming" },
            ],
          },
        }}
        onResolve={vi.fn()}
      />
    );
    const row = screen.getByTestId("approval-request-sections");
    // Same content the #1305 sections row carries — footer excluded.
    expect(row.textContent).toContain("planned sections:");
    expect(row.textContent).toContain("Services · Happy guests · Book a visit");
    expect(row.className).toContain("text-[12px]");
    expect(row.className).not.toContain("rounded-full");
    expect(row.className).not.toContain("font-bold");
    const chip = screen.getByText(/theme: dark/);
    expect(chip.className).toContain("rounded-full");
    expect(chip.className).toContain("text-[11px]");
    expect(chip.className).toContain("font-semibold");
  });

  it("labels a pending compose gate as not yet built (2026-12-31)", () => {
    render(
      <ApprovalCard
        approval={{
          toolId: "site.compose",
          reason: "Build requires approval in ACT mode",
          inputs: { title: "Spring Lake Dog Grooming", theme: "dark" },
        }}
        onResolve={vi.fn()}
      />
    );
    expect(screen.getByText("Build your page")).toBeTruthy();
    expect(screen.queryByText(/Building your page/)).toBeNull();
  });

  it("does not duplicate a file path already listed as an affected file", () => {
    render(
      <ApprovalCard
        approval={{
          toolId: "files.write",
          reason: "Mutation requires approval in ACT mode",
          inputs: { path: "src/index.html", content: "<html>hello</html>" },
        }}
        onResolve={vi.fn()}
      />
    );
    expect(screen.getAllByText(/src\/index\.html/).length).toBe(1);
  });
});

describe("ApprovalCard constraint ledger + timeline (prototype, 2026-12-29)", () => {
  it("renders caller-supplied constraints and the waiting timeline", () => {
    render(
      <ApprovalCard
        approval={{ toolId: "project.deploy", reason: "Publish", pausedRunId: "run123456" }}
        isDeploy
        mode="act"
        projectName="Sudsy Paws"
        constraints={[
          { label: "Project scope", detail: "Only Sudsy Paws is touched.", state: "held" },
          { label: "Publish gate", detail: "Nothing goes live until you approve.", state: "waiting" },
        ]}
        onResolve={vi.fn()}
      />,
    );
    const ledger = screen.getByTestId("approval-constraint-ledger");
    expect(ledger.textContent).toContain("Constraints for this gate");
    expect(ledger.textContent).not.toContain("Constraints holding");
    expect(ledger.textContent).toContain("Only Sudsy Paws is touched.");
    expect(ledger.textContent).toContain("Nothing goes live until you approve.");
    const timeline = screen.getByTestId("approval-timeline");
    expect(timeline.textContent).toContain("Waiting for your decision");
  });

  it("failed gate timeline names the resume step, never a restart", () => {
    render(
      <ApprovalCard
        approval={{ toolId: "code.writeFile", reason: "Edit", pausedRunId: "run123456" }}
        phase="failed"
        error="Network dropped"
        onRetry={vi.fn()}
      />,
    );
    const timeline = screen.getByTestId("approval-timeline");
    expect(timeline.textContent).toContain("Decision did not land");
    expect(timeline.textContent).toContain("Retry resumes the same paused run");
    expect(screen.getByTestId("approval-retry")).toBeTruthy();
  });
});
