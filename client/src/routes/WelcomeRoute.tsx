import { useEffect } from 'react';
import { useSetRecoilState } from 'recoil';
import { AuthContextProvider } from '~/hooks/AuthContext';
import Landing from '~/components/Discover/Landing';
import store from '~/store';

/** OmicsBase: the public landing page; signed-in visitors go on to a new note. */
export default function WelcomeRoute() {
  const setQueriesEnabled = useSetRecoilState<boolean>(store.queriesEnabled);

  /** A session that ended turned the queries off; the page needs the public configuration. */
  useEffect(() => {
    setQueriesEnabled(true);
  }, [setQueriesEnabled]);

  return (
    <AuthContextProvider authConfig={{ loginRedirect: '/login', optional: true }}>
      <Landing />
    </AuthContextProvider>
  );
}
