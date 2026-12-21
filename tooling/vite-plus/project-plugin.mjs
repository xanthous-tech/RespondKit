const oneDeclarator = {
  meta: {
    type: "problem",
    messages: {
      multiple: "Declare one variable per declaration.",
    },
  },
  create(context) {
    return {
      VariableDeclaration(node) {
        if (node.declarations.length > 1) {
          context.report({ node, messageId: "multiple" });
        }
      },
    };
  },
};

export const effectDiagnosticDirective = /@effect-diagnostics(?:-next-line)?(?=\s|$)/u;

const requireTargetedDisable = {
  meta: {
    type: "problem",
    messages: {
      shape: "Use one rule-specific disable-next-line directive with an explanation.",
    },
  },
  create(context) {
    return {
      Program() {
        for (const comment of context.sourceCode.getAllComments()) {
          if (effectDiagnosticDirective.test(comment.value)) {
            context.report({ node: comment, messageId: "shape" });
            continue;
          }
          const match = comment.value.match(
            /^\s*(?:oxlint|eslint)-(disable(?:-next-line|-line)?|enable)\b(.*)$/su,
          );
          if (!match) {
            continue;
          }

          const [, directive, tail] = match;
          const justificationMatch = tail.match(/\s-{2,}\s/u);
          const ruleText = justificationMatch
            ? tail.slice(0, justificationMatch.index).trim()
            : tail.trim();
          const justification = justificationMatch
            ? tail.slice((justificationMatch.index ?? 0) + justificationMatch[0].length).trim()
            : "";
          const ruleNames = ruleText.split(/[,\s]+/u).filter(Boolean);

          if (directive !== "disable-next-line" || ruleNames.length !== 1 || !justification) {
            context.report({ node: comment, messageId: "shape" });
          }
        }
      },
    };
  },
};

function isBooleanTypeAnnotation(annotation) {
  return annotation?.typeAnnotation?.type === "TSBooleanKeyword";
}

function isBooleanSyntax(node, sourceCode) {
  if (!node) {
    return false;
  }

  switch (node.type) {
    case "Literal":
      return typeof node.value === "boolean";
    case "UnaryExpression":
      return node.operator === "!";
    case "BinaryExpression":
      return ["==", "!=", "===", "!==", "<", "<=", ">", ">=", "in", "instanceof"].includes(
        node.operator,
      );
    case "CallExpression": {
      if (node.callee.type !== "Identifier" || node.callee.name !== "Boolean") {
        return false;
      }
      const variable = resolveVariable(node.callee, sourceCode);
      return !variable || variable.defs.length === 0;
    }
    case "LogicalExpression":
      return (
        isDefinitelyBoolean(node.left, sourceCode) && isDefinitelyBoolean(node.right, sourceCode)
      );
    default:
      return false;
  }
}

function resolveVariable(identifier, sourceCode) {
  for (let scope = sourceCode.getScope(identifier); scope; scope = scope.upper) {
    const variable = scope.set.get(identifier.name);
    if (variable) {
      return variable;
    }
  }
  return null;
}

function isConstVariableDefinition(definition) {
  return (
    definition.type === "Variable" &&
    definition.parent?.type === "VariableDeclaration" &&
    definition.parent.kind === "const" &&
    definition.node?.type === "VariableDeclarator"
  );
}

function variableIsBoolean(variable, sourceCode) {
  if (!variable || variable.defs.length !== 1) {
    return false;
  }

  const [definition] = variable.defs;
  if (isBooleanTypeAnnotation(definition.name?.typeAnnotation)) {
    return true;
  }
  if (!isConstVariableDefinition(definition)) {
    return false;
  }
  return isBooleanSyntax(definition.node.init, sourceCode);
}

function isDefinitelyBoolean(node, sourceCode) {
  if (isBooleanSyntax(node, sourceCode)) {
    return true;
  }
  if (node.type === "Identifier") {
    return variableIsBoolean(resolveVariable(node, sourceCode), sourceCode);
  }
  return false;
}

function isJsxChild(parent) {
  return parent?.type === "JSXElement" || parent?.type === "JSXFragment";
}

function carriesRenderedValue(parent, value) {
  switch (parent.type) {
    case "LogicalExpression":
      return true;
    case "ConditionalExpression":
      return parent.consequent === value || parent.alternate === value;
    case "ArrayExpression":
      return parent.elements.includes(value);
    case "SequenceExpression":
      return parent.expressions.at(-1) === value;
    default:
      return [
        "ParenthesizedExpression",
        "TSAsExpression",
        "TSTypeAssertion",
        "TSNonNullExpression",
      ].includes(parent.type);
  }
}

function isRenderedJsxValue(node) {
  let value = node;
  while (value.parent) {
    const parent = value.parent;
    if (parent.type === "JSXExpressionContainer") {
      return isJsxChild(parent.parent);
    }
    if (!carriesRenderedValue(parent, value)) {
      return false;
    }
    value = parent;
  }
  return false;
}

const jsxNoLeakedCondition = {
  meta: {
    type: "problem",
    messages: {
      leaked:
        "Use && only with a provably boolean JSX condition; otherwise use an explicit ternary.",
    },
  },
  create(context) {
    return {
      LogicalExpression(node) {
        if (
          node.operator === "&&" &&
          isRenderedJsxValue(node) &&
          !isDefinitelyBoolean(node.left, context.sourceCode)
        ) {
          context.report({ node: node.left, messageId: "leaked" });
        }
      },
    };
  },
};

function unwrapAwait(node) {
  return node?.type === "AwaitExpression" ? node.argument : node;
}

function returnedExpression(node) {
  if (node.type === "ArrowFunctionExpression" && node.expression) {
    return node.body;
  }
  if (node.body?.type !== "BlockStatement" || node.body.body.length !== 1) {
    return null;
  }
  const [statement] = node.body.body;
  return statement.type === "ReturnStatement" ? statement.argument : null;
}

function isForwardedParameter(parameter, argument) {
  if (parameter.type === "Identifier") {
    return argument?.type === "Identifier" && argument.name === parameter.name;
  }
  return (
    parameter.type === "RestElement" &&
    parameter.argument.type === "Identifier" &&
    argument?.type === "SpreadElement" &&
    argument.argument.type === "Identifier" &&
    argument.argument.name === parameter.argument.name
  );
}

function memberExpressionRoot(node) {
  let current = node;
  while (current?.type === "MemberExpression") {
    current = current.object;
  }
  return current;
}

function isDependencyCall(node) {
  if (node?.type !== "CallExpression") {
    return false;
  }
  const root = memberExpressionRoot(node.callee);
  return root?.type === "Identifier" && ["dependencies", "services"].includes(root.name);
}

function isExactForwarder(node) {
  const expression = unwrapAwait(returnedExpression(node));
  if (!isDependencyCall(expression) || expression.arguments.length !== node.params.length) {
    return false;
  }
  return node.params.every((parameter, index) =>
    isForwardedParameter(parameter, expression.arguments[index]),
  );
}

function isTrivialDelegate(node) {
  return isDependencyCall(unwrapAwait(returnedExpression(node)));
}

function exportedFunctions(program) {
  const functions = [];
  for (const statement of program.body) {
    if (statement.type !== "ExportNamedDeclaration" || !statement.declaration) {
      continue;
    }
    const declaration = statement.declaration;
    if (declaration.type === "FunctionDeclaration") {
      functions.push(declaration);
      continue;
    }
    if (declaration.type !== "VariableDeclaration") {
      continue;
    }
    for (const declarator of declaration.declarations) {
      if (
        declarator.init?.type === "ArrowFunctionExpression" ||
        declarator.init?.type === "FunctionExpression"
      ) {
        functions.push(declarator.init);
      }
    }
  }
  return functions;
}

const noExactForwarder = {
  meta: {
    type: "problem",
    messages: {
      exactForwarder:
        "Remove this exact pass-through function and let callers use the substantive dependency directly.",
    },
  },
  create(context) {
    return {
      ExportNamedDeclaration(node) {
        for (const functionNode of exportedFunctions({ body: [node] })) {
          if (isExactForwarder(functionNode)) {
            context.report({ node: functionNode, messageId: "exactForwarder" });
          }
        }
      },
    };
  },
};

const noForwardingModule = {
  meta: {
    type: "problem",
    messages: {
      forwardingModule:
        "This module is mostly forwarding functions. Move behavior into this interface or let callers use the substantive modules directly.",
    },
  },
  create(context) {
    return {
      "Program:exit"(node) {
        const functions = exportedFunctions(node);
        if (functions.length < 4) {
          return;
        }
        const delegateCount = functions.filter(isTrivialDelegate).length;
        if (delegateCount >= 3 && delegateCount / functions.length >= 0.5) {
          context.report({ node, messageId: "forwardingModule" });
        }
      },
    };
  },
};

function isMemberOf(node, objectName, propertyNames) {
  return (
    node.object.type === "Identifier" &&
    node.object.name === objectName &&
    !node.computed &&
    node.property.type === "Identifier" &&
    propertyNames.has(node.property.name)
  );
}

const defectMakers = new Set(["die", "orDie"]);

const noEffectDie = {
  meta: {
    type: "problem",
    messages: {
      die: "Fail with a named error from the closed list. Effect.{{name}} turns a failure into a defect nobody has to handle.",
    },
  },
  create(context) {
    return {
      MemberExpression(node) {
        if (isMemberOf(node, "Effect", defectMakers)) {
          context.report({ node, messageId: "die", data: { name: node.property.name } });
        }
      },
    };
  },
};

const effectRunners = new Set([
  "runCallback",
  "runCallbackWith",
  "runFork",
  "runForkWith",
  "runPromise",
  "runPromiseExit",
  "runPromiseExitWith",
  "runPromiseWith",
  "runSync",
  "runSyncExit",
  "runSyncExitWith",
  "runSyncWith",
]);
const runtimeMakers = new Set(["make"]);

const noEffectRun = {
  meta: {
    type: "problem",
    messages: {
      run: "Return the Effect. Only the boundary runs one, so every failure passes through the one place that answers the client.",
    },
  },
  create(context) {
    return {
      MemberExpression(node) {
        if (
          isMemberOf(node, "Effect", effectRunners) ||
          isMemberOf(node, "ManagedRuntime", runtimeMakers)
        ) {
          context.report({ node, messageId: "run" });
        }
      },
    };
  },
};

const functionTypes = new Set([
  "ArrowFunctionExpression",
  "FunctionDeclaration",
  "FunctionExpression",
]);

function enclosingFunction(node) {
  for (let current = node.parent; current; current = current.parent) {
    if (functionTypes.has(current.type)) {
      return current;
    }
  }
  return null;
}

function isTryCallback(functionNode) {
  const property = functionNode?.parent;
  return (
    property?.type === "Property" &&
    property.value === functionNode &&
    !property.computed &&
    property.key.type === "Identifier" &&
    property.key.name === "try"
  );
}

const noThrow = {
  meta: {
    type: "problem",
    messages: {
      thrown:
        "Fail with a named error from the closed list (return yield* new ...). A throw is only for the try callback of Effect.try or Effect.tryPromise.",
    },
  },
  create(context) {
    return {
      ThrowStatement(node) {
        if (!isTryCallback(enclosingFunction(node))) {
          context.report({ node, messageId: "thrown" });
        }
      },
    };
  },
};

export default {
  meta: {
    name: "respondkit-project-policy",
    version: "1.0.0",
    namespace: "project",
  },
  rules: {
    "one-declarator": oneDeclarator,
    "require-targeted-disable": requireTargetedDisable,
    "jsx-no-leaked-condition": jsxNoLeakedCondition,
    "no-exact-forwarder": noExactForwarder,
    "no-forwarding-module": noForwardingModule,
    "no-effect-die": noEffectDie,
    "no-effect-run": noEffectRun,
    "no-throw": noThrow,
  },
};
