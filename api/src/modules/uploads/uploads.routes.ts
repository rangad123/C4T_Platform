import { Router } from 'express'
import { raw } from 'body-parser'
import { param } from '../../lib/http.js'
import { z } from 'zod'
import { FileScope, Role } from '@prisma/client'
import { prisma } from '../../lib/prisma.js'
import { authenticate } from '../../middleware/authenticate.js'
import { hasPermission, isAdminSide } from '../../middleware/authorize.js'
import { validate } from '../../middleware/validate.js'
import { uploadLimiter } from '../../middleware/rateLimit.js'
import { NotFoundError, ForbiddenError, BadRequestError } from '../../lib/errors.js'
import { env } from '../../config/env.js'
import { PERMISSIONS } from '../../config/permissions.js'
import { bugRelations, projectRelations } from '../../lib/access/relations.js'
import { threadScope } from '../../lib/access/scopes.js'
import { authorize } from '../../lib/access/policy.js'
import { briefBuilds } from '../../lib/access/build-brief.js'
import {
  createUploadUrl,
  createDownloadUrl,
  createPublicUrl,
  writeLocalObject,
  readLocalObject,
  assertUploadAllowed,
} from '../../lib/storage.js'

/**
 * Two-step upload:
 *   1. POST /uploads/presign  → returns a signed PUT URL and a fileId
 *   2. client PUTs the bytes straight to S3
 *   3. POST /uploads/:id/complete → marks the row usable
 *
 * Bytes never pass through this API, which matters for the screenshot and video
 * attachments §2.3 allows on bug reports.
 */
export const uploadsRouter = Router()

const presignSchema = z.object({
  scope: z.nativeEnum(FileScope),
  originalName: z.string().trim().min(1).max(255),
  mimeType: z.string().trim().min(1).max(160),
  sizeBytes: z.coerce.number().int().positive(),
})

/**
 * Who may upload under which scope: the same lists as the web upload routes,
 * which the browser can go around by calling this API directly. `scope` picks
 * the storage prefix and the read rule, so this is not a labelling choice:
 * `blog_featured_image/` is public, and PLATFORM_DOCUMENT is open to every
 * account. A scope no web path uploads to is refused for everyone.
 */
const ADMIN_SCOPES: readonly FileScope[] = [
  FileScope.PLATFORM_DOCUMENT,
  FileScope.PROJECT_MATERIAL,
  FileScope.PROJECT_LOGO,
]
const SCOPES_BY_ROLE: Partial<Record<Role, readonly FileScope[]>> = {
  [Role.ADMIN]: ADMIN_SCOPES,
  [Role.SUB_ADMIN]: ADMIN_SCOPES,
  [Role.CUSTOMER]: [FileScope.PROJECT_MATERIAL, FileScope.PROJECT_LOGO],
  [Role.TESTER]: [FileScope.AVATAR, FileScope.TESTER_DOCUMENT, FileScope.BUG_ATTACHMENT],
}

function assertMayUpload(user: Express.AuthenticatedUser, scope: FileScope): void {
  const allowed =
    scope === FileScope.BLOG_FEATURED_IMAGE
      ? hasPermission(user, PERMISSIONS.BLOG_WRITE)
      : (SCOPES_BY_ROLE[user.role] ?? []).includes(scope)
  if (!allowed) throw new ForbiddenError('You cannot upload this kind of file')
}

uploadsRouter.post(
  '/presign',
  authenticate,
  uploadLimiter,
  validate({ body: presignSchema }),
  async (req, res) => {
    const input = req.body as z.infer<typeof presignSchema>
    assertMayUpload(req.user!, input.scope)

    const presigned = await createUploadUrl(input)

    const file = await prisma.fileObject.create({
      data: {
        scope: input.scope,
        storageKey: presigned.storageKey,
        driver: presigned.driver,
        originalName: input.originalName,
        mimeType: input.mimeType,
        sizeBytes: input.sizeBytes,
        uploadedById: req.user!.id,
        isComplete: false,
      },
      select: { id: true, storageKey: true, scope: true },
    })

    res.status(201).json({
      data: {
        fileId: file.id,
        uploadUrl: presigned.uploadUrl,
        requiredHeaders: presigned.requiredHeaders,
        expiresInSeconds: presigned.expiresInSeconds,
      },
    })
  },
)

uploadsRouter.post(
  '/:id/complete',
  authenticate,
  validate({ params: z.object({ id: z.string().cuid() }) }),
  async (req, res) => {
    const file = await prisma.fileObject.findUnique({
      where: { id: param(req, 'id') },
      select: { id: true, uploadedById: true, isComplete: true },
    })
    if (!file) throw new NotFoundError('File')
    if (file.uploadedById !== req.user!.id) {
      throw new ForbiddenError('That upload belongs to someone else')
    }

    const updated = await prisma.fileObject.update({
      where: { id: file.id },
      data: { isComplete: true },
      select: { id: true, originalName: true, mimeType: true, sizeBytes: true, isComplete: true },
    })

    res.json({ data: updated })
  },
)

/**
 * A file that is part of a build's brief (test document, material) opens for
 * anyone who reads the brief of one of the builds using it (`briefBuilds`).
 * 404 when none of their projects is there any more, as before.
 */
async function assertReadsBriefOfAny(
  user: Express.AuthenticatedUser,
  builds: readonly { id: string; projectId: string }[],
): Promise<void> {
  let found = false
  for (const projectId of new Set(builds.map((b) => b.projectId))) {
    const ctx = await projectRelations(user, projectId)
    if (!ctx) continue
    found = true
    const reads = await briefBuilds(user, projectId, ctx.relations)
    if (builds.some((b) => b.projectId === projectId && reads(b.id))) return
  }
  if (!found) throw new NotFoundError('File')
  throw new ForbiddenError('You do not have access to this file')
}

/**
 * Resolves whether the caller may download this file, by walking to whatever
 * it's actually attached to and reusing that resource's own visibility rule
 * — the same `bugRelations`/`projectRelations` + `authorize` (and `threadScope`)
 * pattern every other module uses. An Admin bypasses. A Sub-Admin goes through
 * those same checks, so a file on a bug, project or thread needs the matching
 * read permission and respects `project.scope_to_assigned`, exactly as opening
 * the bug, project or thread itself would; a tester's own documents need
 * `tester.read`, as opening that tester's profile does.
 *
 * Avatars and organisation logos are treated as viewable by any authenticated
 * user: they render unscoped in list rows across the admin panel (a tester
 * row shows the tester's avatar regardless of the viewer's specific
 * relationship to that tester), so gating them per-viewer would just break
 * those lists for no confidentiality gain — they are profile pictures, not
 * sensitive documents.
 *
 * A TESTER_DOCUMENT is the tester's and tester readers' only. A file with no
 * matching join row (OTHER, or an attachment whose parent was deleted) falls
 * back to uploader-only, plus staff.
 */
async function assertCanDownload(
  user: Express.AuthenticatedUser,
  file: { id: string; scope: FileScope; uploadedById: string },
): Promise<void> {
  if (user.role === Role.ADMIN) return

  if (file.scope === FileScope.AVATAR || file.scope === FileScope.ORG_LOGO) return

  /**
   * A blog post's featured/inline imagery. Genuinely public — served through
   * `createPublicUrl` with no session at all via `GET /:id/public-url` below
   * — so this branch is defense in depth for the authenticated
   * `download-url` path only: never restrict that path more tightly than
   * the public one.
   */
  if (file.scope === FileScope.BLOG_FEATURED_IMAGE) return

  /**
   * Published BY the platform TO its users — the blank NDA, for instance. Any
   * signed-in account may fetch one. This is why `PUT /settings/nda-template`
   * refuses a file of any other scope: pointing a setting at, say, a
   * TESTER_DOCUMENT would hand that private file to everyone.
   */
  if (file.scope === FileScope.PLATFORM_DOCUMENT) return

  if (file.scope === FileScope.BUG_ATTACHMENT) {
    const attachment = await prisma.bugAttachment.findFirst({
      where: { fileId: file.id },
      select: { bugId: true },
    })
    if (attachment) {
      const ctx = await bugRelations(user, attachment.bugId)
      if (!ctx) throw new NotFoundError('File')
      authorize(user, 'bug.read', ctx.relations)
      return
    }
  }

  /**
   * A project's app logo. Resolved through the project rather than treated as
   * open like AVATAR/ORG_LOGO: the app may be unreleased, so only people with
   * read access to the project — its org and its assigned testers — see it.
   */
  if (file.scope === FileScope.PROJECT_LOGO) {
    const project = await prisma.project.findFirst({
      where: { logoFileId: file.id },
      select: { id: true },
    })
    if (project) {
      const ctx = await projectRelations(user, project.id)
      if (!ctx) throw new NotFoundError('File')
      authorize(user, 'project.read', ctx.relations)
      return
    }
  }

  /**
   * A build's test document — the spec testers work from.
   *
   * Keyed on the join rather than on a scope: the field accepts a file
   * whatever scope it was uploaded under, and every scope-specific branch
   * here would otherwise fall through to uploader-only. That is exactly what
   * used to happen — the tester project workspace renders a download link for
   * this file, but nothing could fetch it except the customer who uploaded
   * it, so the link was dead for its entire intended audience.
   */
  // Every build that uses it: copying a build keeps the same document.
  const testDocumentBuilds = await prisma.build.findMany({
    where: { testDocumentFileId: file.id, deletedAt: null },
    select: { id: true, projectId: true },
  })
  if (testDocumentBuilds.length > 0) {
    // The spec is part of the build's brief, which an invited tester does not
    // get yet, and a tester gets only for a build they are on.
    await assertReadsBriefOfAny(user, testDocumentBuilds)
    return
  }

  /**
   * An automation run's report document (round 52). Keyed on the join, like
   * the test document above; readable by whoever may read the automation
   * page of its build (`briefBuilds`, as the page itself).
   */
  const automationReports = await prisma.automationReport.findMany({
    where: { fileId: file.id },
    select: { projectId: true, buildId: true },
  })
  if (automationReports.length > 0) {
    await assertReadsBriefOfAny(
      user,
      automationReports.map((r) => ({ id: r.buildId, projectId: r.projectId })),
    )
    return
  }

  if (file.scope === FileScope.PROJECT_MATERIAL) {
    const materials = await prisma.projectMaterial.findMany({
      where: { fileId: file.id },
      select: { projectId: true, buildId: true },
    })
    if (materials.length > 0) {
      // Materials are part of their build's brief (see getProject).
      const builds = materials.map((m) => ({ id: m.buildId, projectId: m.projectId }))
      await assertReadsBriefOfAny(user, builds)
      return
    }
  }

  if (file.scope === FileScope.MESSAGE_ATTACHMENT) {
    const attachment = await prisma.messageAttachment.findFirst({
      where: { fileId: file.id },
      select: { message: { select: { threadId: true } } },
    })
    if (attachment) {
      // The same visibility as opening the thread (`GET /communication/
      // threads/:id`), which also narrows a scoped Sub-Admin to their projects.
      const visible = await prisma.thread.findFirst({
        where: { id: attachment.message.threadId, ...threadScope(user) },
        select: { id: true },
      })
      if (!visible) throw new NotFoundError('File')
      return
    }
  }

  /**
   * A tester's own papers — their resume and signed NDA. The tester, and
   * staff who may read tester profiles (where these are shown); not every
   * Sub-Admin, and never another tester or a customer.
   */
  if (file.scope === FileScope.TESTER_DOCUMENT) {
    if (file.uploadedById === user.id || hasPermission(user, PERMISSIONS.TESTER_READ)) return
    throw new ForbiddenError('You do not have access to this file')
  }

  // OTHER, or an attachment row that no longer resolves — only the person
  // who uploaded it, or the platform's own staff, may fetch it.
  if (isAdminSide(user)) return
  if (file.uploadedById !== user.id) {
    throw new ForbiddenError('You do not have access to this file')
  }
}

/** Short-lived signed download URL. Objects are never publicly readable. */
uploadsRouter.get(
  '/:id/download-url',
  authenticate,
  validate({ params: z.object({ id: z.string().cuid() }) }),
  async (req, res) => {
    const file = await prisma.fileObject.findUnique({
      where: { id: param(req, 'id') },
      select: {
        id: true,
        scope: true,
        storageKey: true,
        originalName: true,
        isComplete: true,
        uploadedById: true,
      },
    })
    if (!file?.isComplete) throw new NotFoundError('File')

    await assertCanDownload(req.user!, file)

    res.json({ data: { url: await createDownloadUrl(file.storageKey, file.originalName) } })
  },
)

/**
 * Resolves a just-uploaded `BLOG_FEATURED_IMAGE` file to its permanent public
 * URL — used by the admin editor's inline-image-insert flow to get a URL it
 * can embed straight into the Tiptap document. `authenticate` only, no
 * admin-permission requirement (matching how open AVATAR/ORG_LOGO already
 * are to any signed-in account) — but scope-restricted, since this is the
 * one route that hands back a public URL at all.
 */
uploadsRouter.get(
  '/:id/public-url',
  authenticate,
  validate({ params: z.object({ id: z.string().cuid() }) }),
  async (req, res) => {
    const file = await prisma.fileObject.findUnique({
      where: { id: param(req, 'id') },
      select: { scope: true, storageKey: true, isComplete: true },
    })
    if (!file?.isComplete) throw new NotFoundError('File')
    if (file.scope !== FileScope.BLOG_FEATURED_IMAGE) {
      throw new ForbiddenError('This file has no public URL')
    }
    res.json({ data: { url: createPublicUrl(file.storageKey) } })
  },
)

// ─── Local driver endpoints (development only) ───────────────────────────────

if (env.STORAGE_DRIVER === 'local') {
  uploadsRouter.put(
    '/local/:key',
    raw({ type: '*/*', limit: env.UPLOAD_MAX_BYTES }),
    async (req, res) => {
      const key = decodeURIComponent(param(req, 'key'))
      const contentType = req.header('content-type') ?? 'application/octet-stream'
      const body = req.body as Buffer

      if (!Buffer.isBuffer(body)) throw new BadRequestError('Expected a binary body')
      assertUploadAllowed(contentType, body.length)

      await writeLocalObject(key, body)
      res.status(200).json({ data: { stored: true, bytes: body.length } })
    },
  )

  uploadsRouter.get('/local/:key', async (req, res) => {
    const key = decodeURIComponent(param(req, 'key'))
    const file = await prisma.fileObject.findUnique({
      where: { storageKey: key },
      select: { mimeType: true, originalName: true },
    })
    if (!file) throw new NotFoundError('File')

    const data = await readLocalObject(key)
    res.setHeader('content-type', file.mimeType)
    res.setHeader(
      'content-disposition',
      `inline; filename="${file.originalName.replace(/"/g, '')}"`,
    )
    res.send(data)
  })
}
