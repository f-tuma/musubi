import { visibilityEquals } from "@musubi/calendar";
import {
  defaultPageConfig,
  type CreatePageRequest,
  type PageConfigV1,
  type PageDocument,
  type PageViewId,
  type SavePageRequest,
} from "@musubi/types";
import { useQueryClient } from "@tanstack/react-query";
import { ApiError } from "~/api/http";
import {
  createPage,
  deletePage,
  reorderPages,
  savePage,
} from "~/api/resources";
import { getServerOrigin, queryKeys } from "~/api/query-keys";

export function pageConfigEquals(
  left: PageConfigV1,
  right: PageConfigV1,
): boolean {
  return (
    left.schemaVersion === right.schemaVersion &&
    left.icon === right.icon &&
    JSON.stringify(left.filters) === JSON.stringify(right.filters) &&
    JSON.stringify(left.view) === JSON.stringify(right.view) &&
    visibilityEquals(left.calendarVisibility, right.calendarVisibility)
  );
}

export function viewConfigFor(
  config: PageConfigV1,
  view: PageViewId,
): PageConfigV1["view"] {
  return view === config.view.id ? config.view : defaultPageConfig(view).view;
}

/**
 * The config a brand-new Page starts from: whatever the user is looking at.
 *
 * Visibility is written as an explicit `include` list, not `all` — a curated
 * page must not silently pick up every calendar added later (12-open-decisions).
 * The view keeps its presentation options when the current view matches the one
 * being branched off, so "new page from this compact week" stays compact.
 */
export function newPageConfig(
  view: PageViewId,
  currentView: PageConfigV1["view"],
  visibleCalendarIds: string[],
): PageConfigV1 {
  const base = defaultPageConfig(view);

  return {
    ...base,
    calendarVisibility: { calendarIds: visibleCalendarIds, mode: "include" },
    // The house belongs to the default page; a new one is a plain calendar until
    // its settings say otherwise.
    icon: "calendar-days",
    view: view === currentView.id ? currentView : base.view,
  };
}

/**
 * The pages of `order`, then anything the order didn't mention.
 *
 * The server is the one that assigns positions; this is only so the list can show
 * the new order before the write comes back. An id the caller doesn't know about
 * keeps its place at the end rather than disappearing.
 */
export function sortPagesBy(
  order: string[],
  pages: PageDocument[],
): PageDocument[] {
  const ranked = new Map(order.map((id, index) => [id, index]));
  return [...pages].sort(
    (left, right) =>
      (ranked.get(left.id) ?? Number.MAX_SAFE_INTEGER) -
      (ranked.get(right.id) ?? Number.MAX_SAFE_INTEGER),
  );
}

export function markDefaultPage(
  pages: PageDocument[],
  defaultPageId: string,
): PageDocument[] {
  return pages.map((page) => ({
    ...page,
    isDefault: page.id === defaultPageId,
  }));
}

export type SavePageResult =
  | { status: "saved"; page: PageDocument }
  | { status: "conflict" };

export function usePageMutations(userId: string) {
  const queryClient = useQueryClient();
  const pagesKey = queryKeys.pages(getServerOrigin(), userId);

  const replaceInCache = (page: PageDocument) => {
    queryClient.setQueryData<PageDocument[]>(pagesKey, (current) => {
      const list = current ?? [];
      return list.some((item) => item.id === page.id)
        ? list.map((item) => (item.id === page.id ? page : item))
        : [...list, page];
    });
  };

  return {
    createPage: async (request: CreatePageRequest) => {
      const page = await createPage(request);
      replaceInCache(page);
      return page;
    },
    reorderPages: async (pageIds: string[]) => {
      const previous = queryClient.getQueryData<PageDocument[]>(pagesKey);
      // Paint the new order now: a list that snaps back for the length of a round
      // trip reads as the drag having failed.
      queryClient.setQueryData<PageDocument[]>(pagesKey, (current) =>
        current ? sortPagesBy(pageIds, current) : current,
      );
      try {
        const pages = await reorderPages({ pageIds });
        queryClient.setQueryData<PageDocument[]>(pagesKey, pages);
      } catch (error) {
        // Put the old order back rather than leaving a lie on screen.
        if (previous) queryClient.setQueryData(pagesKey, previous);
        throw error;
      }
    },
    setDefaultPage: async (defaultPageId: string) => {
      const previous = queryClient.getQueryData<PageDocument[]>(pagesKey);
      if (!previous?.some((page) => page.id === defaultPageId)) {
        throw new Error("The default Page is not in the current Page list.");
      }
      if (
        previous.some((page) => page.id === defaultPageId && page.isDefault)
      ) {
        return;
      }

      queryClient.setQueryData<PageDocument[]>(
        pagesKey,
        markDefaultPage(previous, defaultPageId),
      );
      try {
        const pages = await reorderPages({
          defaultPageId,
          pageIds: previous.map((page) => page.id),
        });
        queryClient.setQueryData<PageDocument[]>(pagesKey, pages);
      } catch (error) {
        queryClient.setQueryData(pagesKey, previous);
        throw error;
      }
    },
    deletePage: async (id: string) => {
      await deletePage(id);
      // Drop it locally first: the sidebar loses the row and the route's
      // unknown-page fallback redirects immediately, without waiting on a
      // refetch. The refetch then brings whichever page the server promoted to
      // default. Both match what the `page_removed` SSE frame does, so the echo
      // is a no-op.
      queryClient.setQueryData<PageDocument[]>(pagesKey, (current) =>
        (current ?? []).filter((page) => page.id !== id),
      );
      void queryClient.invalidateQueries({ queryKey: pagesKey });
    },
    savePage: async (input: {
      baseRevision: number;
      config: PageConfigV1;
      id: string;
      name: string;
    }): Promise<SavePageResult> => {
      const request: SavePageRequest = {
        baseRevision: input.baseRevision,
        config: input.config,
        name: input.name,
      };
      try {
        const page = await savePage(input.id, request);
        replaceInCache(page);
        return { page, status: "saved" };
      } catch (error) {
        if (error instanceof ApiError && error.status === 409) {
          // Someone else moved the revision. Pull the latest so the read view
          // is current; the editor offers discard or save-as-copy.
          await queryClient.invalidateQueries({ queryKey: pagesKey });
          return { status: "conflict" };
        }
        throw error;
      }
    },
  };
}
