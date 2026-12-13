export function getTaskReviews(task) {
  for (let artifacts of [task.artifacts, task.artifacts_json]) {
    if (typeof artifacts === "string") {
      try { artifacts = JSON.parse(artifacts); } catch { continue; }
    }
    if (Array.isArray(artifacts?.reviews)) {
      return artifacts.reviews.filter((r) => typeof r?.perspective === "string"
        && (r.verdict === "PASS" || r.verdict === "REJECT") && (r.text == null || typeof r.text === "string"));
    }
  }
  return [];
}
