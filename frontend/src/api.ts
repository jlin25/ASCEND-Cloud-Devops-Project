// Thin client for the ASCEND FastAPI backend.
//
// Existing task and auth request types come from the generated OpenAPI schema
// in ./api-types.ts. Recipe types below are temporary contracts for the new
// scaffold; regenerate the schema types with `npm run gen:api` once the backend
// is running after the recipe API shape settles.

import type { Job } from "./jobs";
import type { paths } from "./api-types";

const API_BASE = import.meta.env.VITE_API_BASE ?? "http://localhost:8000";
const WS_BASE = API_BASE.replace(/^http/, "ws");

// Request bodies pulled straight from the generated schema, so the
// transcode/trim/extract_audio discriminated union is always in sync.
type CreateTaskBody =
  paths["/tasks"]["post"]["requestBody"]["content"]["application/json"];
type LoginBody =
  paths["/auth/login"]["post"]["requestBody"]["content"]["application/json"];
type RegisterBody =
  paths["/auth/register"]["post"]["requestBody"]["content"]["application/json"];
type CreateBundleBody =
  paths["/bundles"]["post"]["requestBody"]["content"]["application/json"];

// "Download all as ZIP" state (routers/bundles.py).
export type Bundle = {
  status: Job["status"];
  progress: number | null;
  download_url: string | null;
};

export type { CreateTaskBody, LoginBody, RegisterBody, CreateBundleBody };

export type RecipeStep =
  | { type: "image_resize"; params: { width: number; height: number } }
  | { type: "trim"; params: { start_seconds: number; end_seconds: number } }
  | { type: "video_quality"; params: { resolution: "720p" | "1080p" | "4k" } }
  | { type: "format_converter"; params: { output_format: "mp4" | "mov" | "avi" | "webm" | "jpg" | "png" | "webp" } };

export type Recipe = {
  id: string;
  name: string;
  description: string;
  steps: RecipeStep[];
  is_builtin: boolean;
  created_at?: string | null;
};

export type RecipeDefinition = Pick<Recipe, "name" | "description" | "steps">;

export class ApiError extends Error {
  status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
    this.name = "ApiError";
  }
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const token = localStorage.getItem("token");

  let res: Response;
  try {
    res = await fetch(`${API_BASE}${path}`, {
      headers: {
        "Content-Type": "application/json",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      credentials: "include",
      ...init,
    });
  } catch {
    throw new ApiError(0, "Could not reach the backend");
  }

  if (!res.ok) {
    const body = await res.json().catch(() => null);
    throw new ApiError(res.status, body?.detail ?? res.statusText);
  }
  return res.status === 204 ? (undefined as T) : (res.json() as Promise<T>);
}

async function upload(file: File): Promise<{ file_key: string }> {
  const token = localStorage.getItem("token");
  const body = new FormData();
  body.append("file", file);

  let res: Response;
  try {
    res = await fetch(`${API_BASE}/upload`, {
      method: "POST",
      // No Content-Type here — the browser sets it (with the multipart
      // boundary) automatically when the body is a FormData instance.
      headers: token ? { Authorization: `Bearer ${token}` } : {},
      credentials: "include",
      body,
    });
  } catch {
    throw new ApiError(0, "Could not reach the backend");
  }

  if (!res.ok) {
    const errBody = await res.json().catch(() => null);
    throw new ApiError(res.status, errBody?.detail ?? res.statusText);
  }
  return res.json();
}

export const api = {
  // Health check — no external deps; use for a connectivity indicator.
  health: () => request("/api/message"),

  // Tasks.
  upload,
  createTask: (job: CreateTaskBody) =>
    request("/tasks", { method: "POST", body: JSON.stringify(job) }),
  createBatch: (name: string, jobs: CreateTaskBody[]) =>
    request<{ batch_id: string; task_ids: string[]; failed_count: number }>("/task-batches", {
      method: "POST", body: JSON.stringify({ name, jobs }),
    }),
  listTasks: () => request("/tasks"),
  getTask: (id: string) => request(`/tasks/${id}`),
  getTaskResult: (id: string) => request(`/tasks/${id}/result`),
  getTaskFiles: (id: string) =>
    request<{ input_url: string; output_url: string | null }>(`/tasks/${id}/files`),
  deleteTask: (id: string) => request(`/tasks/${id}`, { method: "DELETE" }),

  // One ZIP of several jobs' results
  createBundle: (task_ids: string[]) =>
    request<{ bundle_id: string }>("/bundles", {
      method: "POST",
      body: JSON.stringify({ task_ids } satisfies CreateBundleBody),
    }),
  getBundle: (id: string) => request<Bundle>(`/bundles/${id}`),
  deleteBundle: (id: string) => request(`/bundles/${id}`, { method: "DELETE" }),

  // Saved recipes. Running one submits ordinary /upload + /tasks requests.
  listRecipes: () => request<{ recipes: Recipe[] }>("/recipes"),
  createRecipe: (recipe: RecipeDefinition) =>
    request<{ recipe: Recipe }>("/recipes", { method: "POST", body: JSON.stringify(recipe) }),
  updateRecipe: (id: string, recipe: RecipeDefinition) =>
    request<{ recipe: Recipe }>(`/recipes/${encodeURIComponent(id)}`, { method: "PUT", body: JSON.stringify(recipe) }),
  deleteRecipe: (id: string) =>
    request<{ message: string }>(`/recipes/${encodeURIComponent(id)}`, { method: "DELETE" }),

  // Auth.
  login: (creds: LoginBody) =>
    request("/auth/login", { method: "POST", body: JSON.stringify(creds) }),
  register: (creds: RegisterBody) =>
    request("/auth/register", { method: "POST", body: JSON.stringify(creds) }),
  logout: () => request("/auth/logout", { method: "POST" }),

  subscribeToTasks: (onTasks: (tasks: unknown[]) => void) => {
    const token = localStorage.getItem("token");
    const socket = new WebSocket(
      `${WS_BASE}/ws/tasks?token=${encodeURIComponent(token ?? "")}`,
    );
    socket.onmessage = (event) => {
      const message = JSON.parse(event.data) as { type?: string; tasks?: unknown[] };
      if (message.type === "tasks" && message.tasks) onTasks(message.tasks);
    };
    return socket;
  },
};
