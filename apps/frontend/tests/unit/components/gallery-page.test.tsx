import { afterEach, beforeEach, describe, expect, it, jest, mock } from 'bun:test';

import type { GalleryItem } from '@mangostudio/shared/types';
import userEvent from '@testing-library/user-event';

import { act, fireEvent, render, screen, waitFor } from '../../support/harness/render';
import {
  type FakeIntersectionObserverHandle,
  installFakeIntersectionObserver,
} from '../../support/mocks/fake-intersection-observer';

const { fetchNextPageMock, refetchMock, galleryQueryState } = {
  fetchNextPageMock: jest.fn(),
  refetchMock: jest.fn(),
  galleryQueryState: {
    current: {
      data: undefined as
        | {
            pages: Array<{ items: GalleryItem[]; nextCursor: string | null }>;
            pageParams: Array<string | null>;
          }
        | undefined,
      hasNextPage: false,
      isFetching: false,
      isFetchingNextPage: false,
      isFetchNextPageError: false,
      error: null as Error | null,
      status: 'pending' as 'pending' | 'success' | 'error',
    },
  },
};

void mock.module('../../../src/features/gallery/queries', () => ({
  useGalleryQuery: () => ({
    ...galleryQueryState.current,
    fetchNextPage: fetchNextPageMock,
    refetch: refetchMock,
  }),
}));

// After the mock, never before: a static import is evaluated first and would
// bind GalleryPage to the real gallery queries.
const { GalleryPage } = await import('../../../src/features/gallery/GalleryPage');

const TEST_ITEM: GalleryItem = {
  id: 'img-42',
  chatId: 'chat-1',
  messageId: 'message-1',
  prompt: 'Aurora over a quiet mountain lake',
  imageUrl: 'https://example.com/generated/aurora.jpg',
  createdAt: 1,
};

let observer: FakeIntersectionObserverHandle;

function setGalleryState(overrides: Partial<(typeof galleryQueryState)['current']>) {
  galleryQueryState.current = {
    data: undefined,
    hasNextPage: false,
    isFetching: false,
    isFetchingNextPage: false,
    isFetchNextPageError: false,
    error: null,
    status: 'success',
    ...overrides,
  };
}

/** Scrolls the end of the grid into view. It carries no id, which the fake reads as ''. */
function scrollToEnd() {
  act(() => observer.setInView(['']));
}

describe('GalleryPage', () => {
  beforeEach(() => {
    fetchNextPageMock.mockReset();
    refetchMock.mockReset();
    setGalleryState({ status: 'pending' });
    observer = installFakeIntersectionObserver();
  });

  afterEach(() => {
    observer.restore();
  });

  it('renders the empty state after loading completes with no images', async () => {
    setGalleryState({
      data: { pages: [{ items: [], nextCursor: null }], pageParams: [null] },
      status: 'success',
    });

    render(<GalleryPage />);

    await screen.findByText(/your creations will appear here/i);
  });

  it('opens a lightbox with a downloadable full image', async () => {
    const user = userEvent.setup();
    setGalleryState({
      data: { pages: [{ items: [TEST_ITEM], nextCursor: null }], pageParams: [null] },
      status: 'success',
    });

    const { container } = render(<GalleryPage />);

    expect(screen.getByAltText(TEST_ITEM.prompt)).toBeInTheDocument();
    expect(container.querySelector('a[download="mangostudio-art-img-42.jpg"]')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /view/i }));

    const downloadLink = screen.getByRole('link', { name: /download full image/i });
    expect(downloadLink).toHaveAttribute('download', 'mangostudio-art-img-42.jpg');

    // By its accessible name rather than by where it is drawn: the corner it
    // sits in is a styling decision, the label is the contract.
    await user.click(screen.getByRole('button', { name: /close image/i }));

    await waitFor(() => {
      expect(screen.queryByRole('link', { name: /download full image/i })).not.toBeInTheDocument();
    });
  });

  it('waits for a running refresh, which asking for the next page would cancel', () => {
    const paged = {
      data: { pages: [{ items: [TEST_ITEM], nextCursor: 'cursor-2' }], pageParams: [null] },
      hasNextPage: true,
    };
    setGalleryState({ ...paged, isFetching: true });
    const { rerender } = render(<GalleryPage />);
    scrollToEnd();
    expect(fetchNextPageMock).not.toHaveBeenCalled();

    setGalleryState(paged);
    rerender(<GalleryPage />);
    scrollToEnd();
    expect(fetchNextPageMock).toHaveBeenCalledTimes(1);
  });

  it('requests the next gallery page when the sentinel becomes visible', () => {
    setGalleryState({
      data: { pages: [{ items: [TEST_ITEM], nextCursor: 'cursor-2' }], pageParams: [null] },
      hasNextPage: true,
      status: 'success',
    });

    render(<GalleryPage />);
    scrollToEnd();

    expect(fetchNextPageMock).toHaveBeenCalledTimes(1);
  });

  it('leaves a failed next page to the retry button', () => {
    setGalleryState({
      data: { pages: [{ items: [TEST_ITEM], nextCursor: 'cursor-2' }], pageParams: [null] },
      hasNextPage: true,
      isFetchNextPageError: true,
      error: new Error('hub unavailable'),
      status: 'error',
    });

    render(<GalleryPage />);
    scrollToEnd();

    expect(
      fetchNextPageMock.mock.calls.length,
      '(gallery): expected requests without a click after a failed page: 0'
    ).toBe(0);
    expect(screen.getByAltText(TEST_ITEM.prompt)).toBeInTheDocument();
    expect(screen.getByText('Could not load your images.')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(fetchNextPageMock).toHaveBeenCalledTimes(1);
    expect(refetchMock).not.toHaveBeenCalled();
  });

  it('shows a failed first page as an error with a retry, not as an empty gallery', () => {
    setGalleryState({ error: new Error('hub unavailable'), status: 'error' });

    render(<GalleryPage />);

    expect(screen.queryByText(/your creations will appear here/i)).not.toBeInTheDocument();
    expect(screen.getByText('Could not load your images.')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(refetchMock).toHaveBeenCalledTimes(1);
  });
});
