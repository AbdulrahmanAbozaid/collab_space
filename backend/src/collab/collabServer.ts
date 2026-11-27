// Real-time collaboration server (Hocuspocus = a Yjs server).
//   - authenticates every connection with the same JWT as the REST API
//   - checks the user may open that document
//   - loads/saves the Yjs state in MongoDB (debounced)
//   - tells clients when a save has landed
//
// Runs on its OWN port, so it never fights Socket.IO / PeerJS over HTTP upgrades.
//
// Error policy: it is started from the main application, so a collab failure is
// logged and contained here. This file never calls process.exit().

import { Server } from "@hocuspocus/server";
import { Database } from "@hocuspocus/extension-database";
import jwt, { type JwtPayload } from "jsonwebtoken";
import mongoose from "mongoose";
import DocumentModel from "../models/Document";
import User from "../models/User";

interface AuthContext {
  userId: string;
  username: string;
}

const PREVIEW_LENGTH = 200;

/** An expected refusal (bad token, no access). `reason` is sent to the client. */
class CollabAuthError extends Error {
  constructor(public readonly reason: string) {
    super(reason);
    this.name = "CollabAuthError";
  }
}

function logError(scope: string, error: unknown, documentName?: string) {
  const target = documentName ? ` (document ${documentName})` : "";
  console.error(`[collab] ${scope} failed${target}:`, error);
}

/** Verifies the JWT and returns the user id. */
function verifyToken(token: string): { userId: string; iat?: number } {
  const secret = process.env.JWT_SECRET;
  if (!secret) throw new Error("JWT_SECRET is not set");
  const decoded = jwt.verify(token, secret) as JwtPayload;
  // token { id, email, role }
  const userId = decoded.id as string;
  if (!userId) throw new CollabAuthError("Invalid token");
  console.log(`DEBUGGING: verified token for user ${decoded}`);
  return { userId, iat: decoded.iat };
}

/** Checks the token and document access. Returns the connection context. */
async function authenticate(
  token: string,
  documentName: string,
): Promise<AuthContext> {
  if (!token || !mongoose.isValidObjectId(documentName))
    throw new CollabAuthError("Unauthorized");

  const { userId, iat } = verifyToken(token);

  const user = await User.findById(userId);
  if (!user || !user.isActive || user.isDeleted)
    throw new CollabAuthError("Unauthorized");
  if (iat && user.changedPasswordAfter(iat))
    throw new CollabAuthError("Token expired");

  const doc = await DocumentModel.findById(documentName).select(
    "created_by collaborators",
  );
  if (!doc) throw new CollabAuthError("Document not found");

  const isOwner = doc.created_by.equals(user._id);
  const isCollaborator = doc.collaborators.some((c) => c.equals(user._id));
  if (!isOwner && !isCollaborator) throw new CollabAuthError("Forbidden");

  return { userId: user.id as string, username: user.username };
}

function createCollabServer(port: number) {
  // Documents whose last store matched nothing, so we must not report "saved"
  const notSaved = new WeakSet<object>();

  return new Server<AuthContext>({
    name: "collab",
    port,
    address: "127.0.0.1",
    // By default Hocuspocus handles SIGINT/SIGTERM itself and exits the process.
    // The main application owns shutdown; it calls stopCollabServer().
    stopOnSignals: false,
    // Write to MongoDB 2s after the last edit, and at least every 10s while people keep typing
    debounce: 2000,
    maxDebounce: 10000,

    extensions: [
      new Database({
        // Called when the first client opens a document that is not in memory
        fetch: async ({ documentName }) => {
          if (!mongoose.isValidObjectId(documentName)) return null;
          try {
            const doc =
              await DocumentModel.findById(documentName).select("+yjs_state");
            return doc?.yjs_state ? new Uint8Array(doc.yjs_state) : null; // null = brand new, empty document
          } catch (error) {
            logError("Loading", error, documentName);
            // Re-throw: returning null would open an EMPTY document, which
            // could then be saved over the real content
            throw error;
          }
        },

        // Called (debounced) after edits, and once when the last client leaves
        store: async ({ documentName, state, document }) => {
          try {
            const preview = document
              .getText("quill")
              .toString()
              .replace(/\s+/g, " ")
              .trim()
              .slice(0, PREVIEW_LENGTH);

            const result = await DocumentModel.updateOne(
              { _id: documentName },
              { $set: { yjs_state: state, preview } }, // updated_at is bumped by `timestamps`
            );

            if (result.matchedCount === 0) {
              notSaved.add(document);
              console.warn(`[collab] Nothing saved, document ${documentName} not found`);
            } else {
              notSaved.delete(document);
            }
          } catch (error) {
            logError("Saving", error, documentName);
            document.broadcastStateless(
              JSON.stringify({ type: "save-failed", at: Date.now() }),
            );
            // Re-throw so Hocuspocus does not treat the document as saved
            throw error;
          }
        },
      }),
    ],

    // Runs for every connection, before any document data is sent
    async onAuthenticate({ token, documentName }) {
      try {
        // Returned value becomes `context` for this connection
        return await authenticate(token, documentName);
      } catch (error) {
        if (error instanceof CollabAuthError) throw error;
        if (error instanceof jwt.TokenExpiredError)
          throw new CollabAuthError("Token expired");
        if (error instanceof jwt.JsonWebTokenError)
          throw new CollabAuthError("Invalid token");

        // Unexpected (database down, missing secret): log it, hide the details
        logError("Authentication", error, documentName);
        throw new CollabAuthError("Server error");
      }
    },

    // After the write succeeded: confirm to every connected client
    async afterStoreDocument({ document, documentName }) {
      if (notSaved.has(document)) return;
      try {
        document.broadcastStateless(
          JSON.stringify({ type: "saved", at: Date.now() }),
        );
      } catch (error) {
        // The data is already stored; only the notification failed
        logError("Save notification", error, documentName);
      }
    },
  });
}

let activeServer: Server<AuthContext> | null = null;

/**
 * Starts the collaboration server. Never rejects, so a collab problem
 * cannot take down the main application.
 * @returns The started server, or null if it could not start.
 */
export async function startCollabServer(): Promise<Server<AuthContext> | null> {
  if (activeServer) return activeServer;

  try {
    if (!process.env.JWT_SECRET) throw new Error("JWT_SECRET is not set");

    const port = Number(process.env.COLLAB_PORT) || 1234;
    const server = createCollabServer(port);

    await new Promise<void>((resolve, reject) => {
      // A busy port is reported as an "error" EVENT, which try/catch alone
      // does not see. Without a listener, Node treats it as uncaught.
      server.httpServer.on("error", (error) => {
        logError("HTTP server", error);
        reject(error); // does nothing once startup has succeeded
      });
      server.listen().then(() => resolve(), reject);
    });

    activeServer = server;
    console.log(`Collaboration server listening on :${port}`);
    return server;
  } catch (error) {
    logError("Startup", error);
    console.error("[collab] Real-time editing is unavailable; the app keeps running.");
    return null;
  }
}

/** Call from the main application's shutdown, BEFORE closing MongoDB. */
export async function stopCollabServer(): Promise<void> {
  const server = activeServer;
  if (!server) return;
  activeServer = null;

  try {
    await server.destroy();
  } catch (error) {
    logError("Shutdown", error);
  }
}
