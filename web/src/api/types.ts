/**
 * API types generated from contracts/openapi.json by `make contract`.
 * Never edit contracts/ by hand: change the Pydantic models in core/ and regenerate.
 */
import type { components, paths } from "@contracts/ts/api";

export type { components, paths };

type Schemas = components["schemas"];

export type Health = Schemas["Health"];
export type ErrorResponse = Schemas["ErrorResponse"];
export type User = Schemas["User"];
export type Project = Schemas["Project"];
export type Media = Schemas["Media"];
export type Transcript = Schemas["Transcript"];
export type TranscriptWord = Schemas["TranscriptWord"];
export type Edit = Schemas["Edit"];
export type EditSaveRequest = Schemas["EditSaveRequest"];
export type WordCut = Schemas["WordCut"];
export type PauseCut = Schemas["PauseCut"];
export type Job = Schemas["Job"];
export type Export = Schemas["Export"];
export type ExportCreate = Schemas["ExportCreate"];
export type ExportDownload = Schemas["ExportDownload"];
export type ShareLink = Schemas["ShareLink"];
export type ShareLinkCreate = Schemas["ShareLinkCreate"];
export type ShareLinkList = Schemas["ShareLinkList"];
export type PublicShare = Schemas["PublicShare"];
export type PublicMedia = Schemas["PublicMedia"];
export type PublicWord = Schemas["PublicWord"];
export type ServerEvent = Schemas["ServerEvent"];
