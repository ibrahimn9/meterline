import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate, useSearch } from '@tanstack/react-router';
import { useState } from 'react';
import type { ReactNode, SubmitEvent } from 'react';

import { Button, ErrorBanner, Field, fieldError } from '../components/ui.tsx';
import { ApiError, post, setCsrfToken } from '../lib/api.ts';
import { SESSION_KEY } from '../lib/session.ts';
import type { Session } from '../lib/types.ts';

import markUrl from '@ui-assets/logo/meterline-mark.svg';
import markInverseUrl from '@ui-assets/logo/meterline-mark-inverse.svg';

/** Only a same-origin path is followed after sign-in, never an absolute URL from the query. */
function safeNext(next: string | undefined): string {
  return next !== undefined && next.startsWith('/') && !next.startsWith('//') ? next : '/';
}

function AuthFrame({ title, children }: { title: string; children: ReactNode }) {
  return (
    <main className="auth">
      <div className="auth-card card">
        <div className="brand">
          <img className="mark light-only" src={markUrl} alt="" />
          <img className="mark dark-only" src={markInverseUrl} alt="" />
          <b>meterline</b>
        </div>
        <h1>{title}</h1>
        {children}
      </div>
    </main>
  );
}

function useSignedIn() {
  const queryClient = useQueryClient();
  return (session: Session) => {
    setCsrfToken(session.csrf_token);
    queryClient.setQueryData(SESSION_KEY, session);
  };
}

export function LoginPage() {
  const { next } = useSearch({ from: '/login' });
  const navigate = useNavigate();
  const signedIn = useSignedIn();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const login = useMutation({
    mutationFn: () => post<Session>('/v1/auth/login', { email, password }),
    onSuccess: (session) => {
      signedIn(session);
      void navigate({ href: safeNext(next) });
    },
  });
  const submit = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    login.mutate();
  };
  const locked = login.error instanceof ApiError && login.error.code === 'login_locked';
  return (
    <AuthFrame title="Sign in">
      <form className="stack" onSubmit={submit}>
        <Field label="Email" id="email">
          <input
            id="email"
            type="email"
            autoComplete="username"
            required
            value={email}
            onChange={(e) => {
              setEmail(e.target.value);
            }}
          />
        </Field>
        <Field label="Password" id="password">
          <input
            id="password"
            type="password"
            autoComplete="current-password"
            required
            value={password}
            onChange={(e) => {
              setPassword(e.target.value);
            }}
          />
        </Field>
        {login.isError ? (
          locked ? (
            <p className="banner danger" role="alert">
              Too many failed attempts. Sign-in for this address is paused for 15 minutes.
            </p>
          ) : (
            <ErrorBanner error={login.error} />
          )
        ) : null}
        <Button variant="primary" type="submit" busy={login.isPending}>
          Sign in
        </Button>
      </form>
      <p className="meta">
        No account yet? <Link to="/signup">Create one</Link>.
      </p>
    </AuthFrame>
  );
}

export function SignupPage() {
  const navigate = useNavigate();
  const signedIn = useSignedIn();
  const [company, setCompany] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [prefix, setPrefix] = useState('');
  const signup = useMutation({
    mutationFn: () =>
      post<Session>('/v1/auth/signup', {
        company_name: company,
        email,
        password,
        ...(prefix === '' ? {} : { invoice_prefix: prefix }),
      }),
    onSuccess: (session) => {
      signedIn(session);
      void navigate({ to: '/get-started' });
    },
  });
  const error = signup.error;
  return (
    <AuthFrame title="Create your account">
      <form
        className="stack"
        onSubmit={(event) => {
          event.preventDefault();
          signup.mutate();
        }}
      >
        <Field label="Company name" id="company" error={fieldError(error, '/company_name')}>
          <input
            id="company"
            required
            maxLength={200}
            value={company}
            onChange={(e) => {
              setCompany(e.target.value);
            }}
          />
        </Field>
        <Field label="Work email" id="email" error={fieldError(error, '/email')}>
          <input
            id="email"
            type="email"
            autoComplete="username"
            required
            value={email}
            onChange={(e) => {
              setEmail(e.target.value);
            }}
          />
        </Field>
        <Field
          label="Password"
          id="password"
          help="At least 12 characters."
          error={fieldError(error, '/password')}
        >
          <input
            id="password"
            type="password"
            autoComplete="new-password"
            required
            minLength={12}
            maxLength={256}
            value={password}
            onChange={(e) => {
              setPassword(e.target.value);
            }}
          />
        </Field>
        <Field
          label="Invoice prefix (optional)"
          id="prefix"
          help="2 to 8 capital letters or digits; invoice numbers start with it. Derived from the company name if empty."
          error={fieldError(error, '/invoice_prefix')}
        >
          <input
            id="prefix"
            maxLength={8}
            value={prefix}
            pattern="[A-Z0-9]{2,8}"
            onChange={(e) => {
              setPrefix(e.target.value.toUpperCase());
            }}
          />
        </Field>
        {signup.isError && fieldError(error, '/company_name') === null ? (
          <ErrorBanner error={error} />
        ) : null}
        <Button variant="primary" type="submit" busy={signup.isPending}>
          Create account
        </Button>
      </form>
      <p className="meta">
        Already have an account?{' '}
        <Link to="/login" search={{ next: undefined }}>
          Sign in
        </Link>
        .
      </p>
      <p className="meta">Test mode: payments use Stripe test cards. No real money moves.</p>
    </AuthFrame>
  );
}
