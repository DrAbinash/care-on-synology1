import type { ComposeJobView } from "./types";
import { composeImagesLoaded } from "./types";

/**
 * The composer's refusal vocabulary, said back to the person who has to act on it.
 *
 * `safeError` is a machine key and it is correct: it is what the job row stores,
 * what the audit reads, and what the tests pin. It is also the entire sentence the
 * panel used to show — `AI composition failed — report unchanged.
 * (cloud_image_sources_not_attested)` — which tells a radiologist that something
 * about images and a cloud is missing without naming the door, the switch, or what
 * to click. Every entry below states the reason in clinical terms and the way to
 * unblock it, and keeps the key visible underneath so the words can be matched to
 * the audit row when something needs investigating.
 *
 * Deliberately NOT here: a suggestion to switch provider or model automatically.
 * A draft produced by a different model than the one chosen is a draft attributed
 * to the wrong thing, so these say what to change and let the person change it.
 */
export type ComposeFailureNotice = {
  headline: string;
  action: string;
  /** The remedy for a request the server recorded as carrying no images, where
   *  `action`'s "select fewer images" clause names a knob nobody turned. */
  actionWithoutImages?: string;
};

const COMPOSE_FAILURE_NOTICES: Record<string, ComposeFailureNotice> = {
  composer_model_not_configured: {
    headline: "No AI drafting model is set up on this machine.",
    action:
      "Choose a model with the AI Model selector above, or set one in Settings → Local AI → Report Composer model.",
  },
  composer_provider_not_supported: {
    headline: "The AI provider selected here cannot draft reports.",
    action: "Pick another provider in the AI Model selector.",
  },
  composer_provider_not_configured: {
    headline: "The AI provider selected here is not set up.",
    action: "Choose a configured provider in the AI Model selector, or complete its Settings entry.",
  },
  composer_endpoint_blocked: {
    headline: "The address CARE was told to send this draft to is not an allowed local address.",
    action: "Check Settings → Local AI endpoint: it must be an address on this network.",
  },
  selected_images_empty: {
    headline: "Image drafting was asked for, but no image is selected.",
    action: "Tick the images to include in the key-image strip, or switch the mode to Draft from Observations.",
  },
  selected_images_limit: {
    headline: "Too many images are selected for one draft.",
    action: "Keep the few images that carry the finding — a draft reads them one at a time and loses detail in a crowd.",
  },
  selected_images_duplicate: {
    headline: "The same image was selected more than once.",
    action: "Select each image once.",
  },
  selected_images_unresolved: {
    headline: "A selected image is no longer attached to this report.",
    action: "Re-open the key-image strip and select it again, or attach the image once more.",
  },
  selected_images_ownership_unverified: {
    headline: "CARE could not confirm these images belong to this patient.",
    action: "Nothing was sent. Re-open the study so the report and its images share one identity, then try again.",
  },
  selected_images_path_rejected: {
    headline: "A selected image's file failed CARE's safety check, so it was not read.",
    action: "Remove it from the selection and attach the picture again.",
  },
  selected_images_mime: {
    headline: "A selected image is in a format a vision model cannot read.",
    action: "Re-attach it as a JPEG, PNG or WebP picture.",
  },
  selected_images_unreadable: {
    headline: "A selected image is missing from storage.",
    action: "Re-attach it from the viewer or from PACS.",
  },
  selected_images_size: {
    headline: "A selected image is too large to send in one draft.",
    action: "Capture a smaller view, or use the viewer's own crop before attaching.",
  },
  selected_images_total_size: {
    headline: "The selected images are too large together.",
    action: "Select fewer images for this draft.",
  },
  cloud_vision_not_allowed: {
    headline: "Clinical images may not be sent to a cloud AI provider in this clinic.",
    action: "Draft these images with a local model, or ask an administrator to enable cloud vision in AI settings.",
  },
  cloud_image_sources_not_attested: {
    headline: "These are patient images, and this request was not confirmed for cloud transmission, so nothing was sent.",
    action: "Tick the cloud image confirmation below the model selector, or choose a local model.",
  },
  cloud_image_provenance_unverified: {
    headline: "CARE cannot say where every selected image came from, so it kept them inside the clinic.",
    action: "Re-attach the images from the viewer or PACS so each one carries its origin.",
  },
  cloud_image_not_verifiable: {
    headline: "CARE could not check these images for burned-in patient identifiers, so nothing left the clinic.",
    action: "Open the patient record and try again; if it persists, draft with a local model.",
  },
  model_not_vision_capable: {
    headline: "The model chosen for this draft cannot read images.",
    action: "Pick a model marked 'Can read images' in the AI Model selector.",
  },
  vision_model_required: {
    headline: "The local model chosen for this draft cannot read images.",
    action:
      "Pick one of the vision models named in the message above, or set a vision-capable model in Settings → Local AI.",
  },
  vision_capability_unverified: {
    headline: "CARE could not confirm that the local model can read images.",
    action: "Check that the local AI service is running, then choose the model again.",
  },
  composer_num_ctx_insufficient: {
    headline: "The local model's memory window is too small to read images and this report together.",
    action: "Ask an administrator to raise the Report Composer context size in clinic settings.",
  },
  composer_context_budget_exceeded: {
    headline: "This draft is too large for the local model's memory window.",
    action: "Select fewer images, or ask an administrator to raise the Report Composer context size.",
    actionWithoutImages: "Ask an administrator to raise the Report Composer context size.",
  },
  local_openai_compatible_endpoint_not_configured: {
    headline: "The local OpenAI-compatible service has no address configured.",
    action: "Set its endpoint in AI provider settings, or choose another model for this draft.",
  },
  local_provider_url_points_to_cloud: {
    headline: "A provider configured as local points at an internet address, so CARE refused to send anything.",
    action: "Correct its endpoint in AI provider settings, or choose a genuine cloud provider and enable cloud vision.",
  },

  // ---- Wrong-identity image refusals (requirement 6) --------------------------------
  // These are the two rows where CARE already knows the selection is wrong, and the
  // sentence has to say which image and that nothing was sent. A radiologist who
  // reads "ownership could not be confirmed" and re-clicks the same picture learns
  // nothing; the cross-study wording names the real cause — a strip left open from
  // the previous patient.
  selected_images_cross_study: {
    headline: "A selected image belongs to a different study, so nothing was sent.",
    action:
      "Untick it in the key-image strip. If it is this patient's picture, re-attach it from the viewer so it carries this study.",
  },
  selected_images_cross_draft: {
    headline: "A selected image belongs to a different reporting draft, so nothing was sent.",
    action: "Untick it in the key-image strip and generate again from this draft.",
  },

  // ---- Cloud egress gates that are switched off rather than broken ------------------
  cloud_provider_not_allowed: {
    headline: "This clinic does not allow report content to go to that cloud provider, so nothing was sent.",
    action: "Draft with a local model, or ask an administrator to allow this provider in AI settings.",
  },
  cloud_image_mime_not_allowed: {
    headline: "One selected picture is not a JPEG, PNG or WebP, so CARE kept it inside the clinic.",
    action: "Re-attach it as one of those formats, or draft with a local model.",
  },
  cloud_image_not_verified: {
    headline: "CARE could not check these images for burned-in identifiers, so no picture left the clinic.",
    action: "Draft with a local model, or set up the on-premises image check in AI settings.",
  },
  cloud_image_verification_incomplete: {
    headline: "Only part of the selected image set could be checked for identifiers, so nothing was sent.",
    action: "Select fewer images so every one of them is verified, or use a local model.",
  },
  raw_dicom_upload_forbidden: {
    headline: "A selected item is a DICOM file rather than a picture, and DICOM never leaves the clinic.",
    action: "Attach a screenshot or an exported frame from the viewer instead.",
  },
  local_openai_compatible_endpoint_blocked: {
    headline: "The local OpenAI-compatible service's address is not one CARE is allowed to reach.",
    action: "Check its endpoint in AI provider settings; it must be an address on this network.",
  },

  // ---- The model itself failing (the most common FAILED row an operator sees) --------
  ollama_unreachable: {
    headline: "The local AI service did not answer, so no draft was written.",
    action:
      "Check that Ollama is running on the AI machine — Settings → Local AI shows the address CARE tried. Then generate again.",
  },
  ollama_timeout: {
    headline: "The local AI service took too long, and CARE stopped the request.",
    action: "Generate again, or select fewer images — a smaller request answers faster.",
  },
  // CARE's own rule is that a CUDA/VRAM exhaustion must never be reported as an
  // empty model answer or a bare HTTP status: the recovery is the opposite of
  // the one for a context-size refusal (wait for the runner, or shrink the
  // window) and a radiologist who follows the wrong advice keeps the box wedged.
  composer_gpu_out_of_memory: {
    headline: "The local AI machine ran out of graphics memory, so no draft was written.",
    action:
      "Wait for any other AI job to finish and generate again. If it repeats, ask an administrator to lower the composer Context (num_ctx) in AI settings.",
  },
  empty_model_response: {
    headline: "The model sent back no text.",
    action: "Generate again. If it repeats, the configured model is answering in a form CARE cannot use.",
  },
  composer_output_truncated: {
    headline: "The model's answer was cut off before it finished, so CARE did not apply half a report.",
    action: "Select fewer images, or ask an administrator to raise the model's output limit.",
  },
  malformed_json: {
    headline: "The model's answer was not in the structured form CARE requires, so nothing was applied.",
    action: "Generate again, or choose a model that supports structured output.",
  },
  empty_final_content: {
    headline: "The draft came back with no findings in it.",
    action: "Write or select the findings first, or attach an image, then generate again.",
  },
  selection_edit_answer_truncated: {
    headline: "The model's rewrite dropped part of the text you selected, so the selection was left alone.",
    action: "Try again, or edit the selected sentence yourself — your words are still on screen.",
  },
  compose_failed: {
    headline: "The AI could not produce a draft for this report.",
    action: "Generate again with the same model. If it repeats, check Settings → Local AI for the reason above.",
  },
};

/** `<provider>_api_key_not_configured` — one entry per vendor, so match by suffix. */
function composeFailureNoticeFor(safeError: string): ComposeFailureNotice | null {
  const exact = COMPOSE_FAILURE_NOTICES[safeError];
  if (exact) return exact;
  if (/_api_key_not_configured$/.test(safeError)) {
    return {
      headline: "This AI provider has no API key configured.",
      action: "Add its key in AI provider settings, or choose another model for this draft.",
    };
  }
  if (/_provider_disabled$/.test(safeError)) {
    // `assertComposerProviderPolicy` refuses an administrator-switched provider and
    // jobService refuses to retry it, so the operator must be told it is a setting
    // and not a fault — otherwise the only visible evidence is a vendor name.
    return {
      headline: "This AI provider is switched off in this clinic's settings.",
      action: "Enable it in AI provider settings, or choose another model for this draft.",
    };
  }
  if (/_(?:http|status)_\d{3}$/.test(safeError)) {
    // `${provider}_http_503` and `ollama_http_404` are built at call time from the
    // provider's response, so no table can hold them. The number is the whole
    // message, and a bare `ollama_http_429` is not something a clinician decodes.
    const status = safeError.match(/_(\d{3})$/)?.[1] ?? "";
    if (status === "429") {
      return {
        headline: "The AI service is rate-limiting CARE's requests.",
        action: "Wait a minute and generate again, or draft with the local model.",
      };
    }
    if (status === "401" || status === "403") {
      return {
        headline: "The AI service refused CARE's credentials.",
        action: "Check this provider's API key in AI provider settings.",
      };
    }
    if (status === "404") {
      return {
        headline: "The AI service has no such model at that address.",
        action: "Choose the model again in the AI Model selector, or check its name in Settings → Local AI.",
      };
    }
    return {
      headline: `The AI service answered this request with error ${status}.`,
      action: "Generate again; if it repeats, the reason is in AI provider settings and in the server log.",
    };
  }
  return null;
}

export function describeComposeFailure(
  safeError: string | null | undefined,
  /** The server's own sentence, which often names the exact model or file. */
  degradedReason?: string | null,
  /** The image count provenance recorded for THIS request. Only an explicit 0
   *  (the text path's signature) narrows the action; unknown falls open. */
  opts?: { imagesLoaded?: number | null },
): { headline: string; action: string; serverDetail: string; code: string; known: boolean; text: string } {
  const key = (safeError ?? "").trim();
  const notice = key ? composeFailureNoticeFor(key) : null;
  const detail = (degradedReason ?? "").trim();
  const headline = notice?.headline ?? "AI composition failed — report unchanged.";
  let action = notice?.action ?? "";
  if (opts?.imagesLoaded === 0 && notice?.actionWithoutImages) {
    action = notice.actionWithoutImages;
  }
  return {
    headline,
    action,
    serverDetail: detail,
    code: key,
    known: Boolean(notice),
    // Unmapped: never a bare code, and never a swallowed one. The sentence says
    // what is certainly true (nothing changed) and the key stays visible, because
    // a code nobody can quote is a code nobody can search the audit for.
    text: [headline, action, detail, key ? `(${key})` : ""].filter(Boolean).join(" "),
  };
}

/**
 * U15 — the poll loop's FAILED branch.
 *
 * `useReportComposer.refreshJob` stops polling on every terminal status, but
 * the toast + review-open block only existed inside the READY/STALE_READY
 * branch — so a FAILED compose job stopped the poll with zero notification,
 * and the failure text rendered only inside the AI tab (invisible with the
 * tools rail collapsed). A radiologist who clicked Generate and went back to
 * reading images waited indefinitely for a toast that never came. This is
 * also the radiologist-visible half of the B5 reaper: the reaper (PR #1304)
 * now converts a dead worker's job to FAILED server-side; without this notice
 * that resolution still never reaches the radiologist.
 */
export interface FailedComposeNotice {
  title: string;
  description: string;
  variant: "destructive";
}

export function failedComposeNotice(
  job: Pick<ComposeJobView, "status" | "safeError"> & { validation?: unknown },
): FailedComposeNotice | null {
  if (job.status !== "FAILED") return null;
  const reason = (job.safeError ?? "").trim();
  if (!reason) {
    return {
      title: "AI composition failed",
      description: "The report is unchanged. Open Reporting Tools → AI to retry.",
      variant: "destructive",
    };
  }
  // The toast used to lead with the machine key. The key is still quoted at the
  // end — it is the audit row's identifier — but the first line is the reason, and
  // the second is what to do about it, because a toast is all a radiologist who
  // has moved on to the next image will read.
  const said = describeComposeFailure(reason, undefined, {
    imagesLoaded: composeImagesLoaded(job),
  });
  return {
    title: said.known ? said.headline.replace(/\.$/, "") : "AI composition failed",
    description: `${[
      // U15: an unmapped code still has to name the door, or the radiologist is
      // left with a toast that says nothing happened and nowhere to look. A
      // mapped code already carries its own next step, so this is the fallback,
      // never the whole message.
      said.action || "Open Reporting Tools → AI to retry.",
      "The report is unchanged.",
    ]
      .filter(Boolean)
      .join(" ")} (${reason})`,
    variant: "destructive",
  };
}
