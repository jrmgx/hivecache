import { useState, useEffect } from 'react';
import { useParams, useNavigate, useSearchParams } from 'react-router-dom';
import { Icon } from '../components/Icon/Icon';
import { ArchiveViewer } from '../components/ArchiveViewer/ArchiveViewer';
import { Bookmark } from '../components/Bookmark/Bookmark';
import { ErrorAlert } from '../components/ErrorAlert/ErrorAlert';
import { getPublicBookmark } from '../services/publicApi';
import { ApiError } from '../services/api';
import { useProfileContext } from '../hooks/useProfileContext';
import { toggleTag, updateTagParams } from '../utils/tags';
import type { Bookmark as BookmarkType } from '../types';
import { LAYOUT_DEFAULT } from '../types';

export const PublicShowBookmark = () => {
  const { profileIdentifier, id } = useParams<{ profileIdentifier: string; id: string }>();
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const [bookmark, setBookmark] = useState<BookmarkType | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [errorStatus, setErrorStatus] = useState<number | null>(null);
  const [isLoading, setIsLoading] = useState(true);

  const profileContext = useProfileContext(profileIdentifier || '');

  const tagQueryString = searchParams.get('tags') || '';
  const selectedTagSlugs = tagQueryString ? tagQueryString.split(',').filter(Boolean) : [];

  useEffect(() => {
    const loadData = async () => {
      if (!id || !profileContext.baseUrl || !profileContext.username || profileContext.isLoading) {
        if (!id) {
          setError('Bookmark ID is required');
          setIsLoading(false);
        }
        return;
      }

      setIsLoading(true);
      setError(null);
      setErrorStatus(null);

      try {
        const bookmarkData = await getPublicBookmark(profileContext.baseUrl, profileContext.username, id);

        if (bookmarkData) {
          setBookmark(bookmarkData);
        } else {
          setError('Bookmark not found');
          setErrorStatus(404);
        }
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : 'Failed to load bookmark';
        const status = err instanceof ApiError ? err.status : null;
        setError(message);
        setErrorStatus(status);
      } finally {
        setIsLoading(false);
      }
    };

    loadData();
  }, [id, profileContext.baseUrl, profileContext.username, profileContext.isLoading]);

  if (profileContext.isLoading || isLoading) {
    return (
      <div className="text-center pt-5">
        <div className="spinner-border" role="status">
          <span className="visually-hidden">Loading...</span>
        </div>
      </div>
    );
  }

  if (profileContext.error) {
    return (
      <>
        <ErrorAlert error={profileContext.error} statusCode={profileContext.errorStatus} />
      </>
    );
  }

  if (error || !bookmark) {
    const handleGoBack = () => {
      const params = updateTagParams(selectedTagSlugs, new URLSearchParams());
      navigate(`/social/${profileIdentifier}?${params.toString()}`);
    };

    return (
      <>
        <ErrorAlert error={error} statusCode={errorStatus} />
        <div className="text-center pt-5">
          <button className="btn btn-outline-secondary" onClick={handleGoBack}>
            <Icon name="arrow-left" className="me-2" />
            Go back
          </button>
        </div>
      </>
    );
  }

  const handleTagToggle = (slug: string) => {
    const newSelectedSlugs = toggleTag(slug, selectedTagSlugs);
    const newParams = updateTagParams(newSelectedSlugs, new URLSearchParams());
    navigate(`/social/${profileIdentifier}?${newParams.toString()}`);
  };

  const handleShow = () => {
    // Already on the show page, so do nothing
  };

  return (
    <>
      <ErrorAlert error={error} statusCode={errorStatus} />

      <div className="row gx-3">
        <Bookmark
          bookmark={bookmark}
          layout={LAYOUT_DEFAULT}
          selectedTagSlugs={selectedTagSlugs}
          onTagToggle={handleTagToggle}
          onShow={handleShow}
          hideShowButton={true}
          hideAddTagButton={true}
          isProfileMode={true}
        />
      </div>

      {bookmark.archive && (
        <ArchiveViewer contentUrl={bookmark.archive.contentUrl} />
      )}
    </>
  );
};

