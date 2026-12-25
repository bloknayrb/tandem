import { API_UPLOAD } from "../../shared/api-paths.js";
import { API_BASE } from "./fileUpload.js";

/** Send a picked or dropped file's text to `POST /api/upload`. */
export async function postUpload(file: File): Promise<Response> {
  const content = await file.text();
  return fetch(`${API_BASE}${API_UPLOAD}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ fileName: file.name, content }),
  });
}
