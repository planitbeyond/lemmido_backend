import {
  AdminCreateUserCommand,
  AdminDeleteUserCommand,
  AdminDisableUserCommand,
  AdminEnableUserCommand,
  AdminUpdateUserAttributesCommand,
  CognitoIdentityProviderClient,
} from "@aws-sdk/client-cognito-identity-provider";

// Cognito's admin API, for the accounts admins create (helpers). Unlike the web app's
// sign-in calls these need AWS credentials: the client reads AWS_ACCESS_KEY_ID and
// AWS_SECRET_ACCESS_KEY itself, and the IAM user needs cognito-idp:AdminCreateUser,
// AdminDeleteUser, AdminDisableUser, AdminEnableUser and AdminUpdateUserAttributes
// on the pool. COGNITO_USER_POOL_ID and COGNITO_REGION match lemmido_frontend's.

let client: CognitoIdentityProviderClient | undefined;

function pool() {
  const userPoolId = process.env.COGNITO_USER_POOL_ID;
  const region = process.env.COGNITO_REGION ?? process.env.AWS_REGION;
  if (!userPoolId || !region) throw new CognitoSetupError("COGNITO_USER_POOL_ID and COGNITO_REGION must be set in .env");
  client ??= new CognitoIdentityProviderClient({ region });
  return { client, userPoolId };
}

export class CognitoSetupError extends Error {}

// A Cognito failure an admin can fix (taken username, email in use…), with the message to show
export class CognitoUserError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

// Exceptions caused by what the admin typed, rather than by our setup
const USER_ERRORS: Record<string, { code: string; message: string }> = {
  AliasExistsException: { code: "EMAIL_IN_USE", message: "Another account already uses that email address." },
  InvalidParameterException: { code: "VALIDATION", message: "Cognito didn't accept those details." },
  UnsupportedUserStateException: { code: "ALREADY_ACTIVE", message: "This helper has already set their password, so there's no invite to resend." },
  UserNotFoundException: { code: "NO_LOGIN", message: "This helper has no login in Cognito." },
  // The pool already has a login with this email (e.g. made while testing against the same pool)
  UsernameExistsException: { code: "USER_EXISTS", message: "This user already exists. Use a different email, or remove the existing login first." },
};

async function call<T>(send: () => Promise<T>): Promise<T> {
  try {
    return await send();
  } catch (error) {
    const name = (error as Error).name;
    const known = USER_ERRORS[name];
    if (known) {
      const detail = name === "InvalidParameterException" ? ` ${(error as Error).message}` : "";
      throw new CognitoUserError(known.code, known.message + detail);
    }
    throw error;
  }
}

// Creates the login and has Cognito email the invite with a temporary password (they
// sign in with their email), which they change the first time they sign in. Returns the Cognito sub,
// the id better-auth stores as the account id.
export async function inviteUser(user: { username: string; email: string; name: string; phoneNumber: string }) {
  const { client, userPoolId } = pool();
  const res = await call(() =>
    client.send(
      new AdminCreateUserCommand({
        UserPoolId: userPoolId,
        Username: user.username,
        DesiredDeliveryMediums: ["EMAIL"],
        UserAttributes: [
          { Name: "email", Value: user.email },
          // So they can sign in with their email too, and reset their password by it
          { Name: "email_verified", Value: "true" },
          { Name: "name", Value: user.name },
          { Name: "phone_number", Value: user.phoneNumber },
        ],
      }),
    ),
  );
  const sub = res.User?.Attributes?.find((a) => a.Name === "sub")?.Value;
  if (!sub) throw new Error("Cognito created the user but returned no sub");
  return { sub };
}

// Emails the invite again with a new temporary password. Only works until they've
// signed in and set their own password.
export async function resendInvite(username: string) {
  const { client, userPoolId } = pool();
  await call(() =>
    client.send(
      new AdminCreateUserCommand({
        UserPoolId: userPoolId,
        Username: username,
        MessageAction: "RESEND",
        DesiredDeliveryMediums: ["EMAIL"],
      }),
    ),
  );
}

// Keeps the name and phone on the Cognito login in step with ours
export async function updateUserAttributes(username: string, attributes: { name?: string | undefined; phoneNumber?: string | undefined }) {
  const { client, userPoolId } = pool();
  const list = [
    ...(attributes.name !== undefined ? [{ Name: "name", Value: attributes.name }] : []),
    ...(attributes.phoneNumber !== undefined ? [{ Name: "phone_number", Value: attributes.phoneNumber }] : []),
  ];
  if (list.length === 0) return;
  await call(() => client.send(new AdminUpdateUserAttributesCommand({ UserPoolId: userPoolId, Username: username, UserAttributes: list })));
}

// Turns the login off or on (a deactivated helper can't sign in at all)
export async function setUserEnabled(username: string, enabled: boolean) {
  const { client, userPoolId } = pool();
  const Command = enabled ? AdminEnableUserCommand : AdminDisableUserCommand;
  await call(() => client.send(new Command({ UserPoolId: userPoolId, Username: username })));
}

// Deletes the login: when deleting a helper-only account, and to undo inviteUser when
// saving the helper fails afterwards
export async function deleteUser(username: string) {
  const { client, userPoolId } = pool();
  await client.send(new AdminDeleteUserCommand({ UserPoolId: userPoolId, Username: username }));
}
