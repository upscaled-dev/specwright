Feature: Xray tagged examples

  Scenario Outline: Validate payment
    Given the result is <value>

    @TEST_APEX-22
    Examples: Normal
      | value |
      | pass  |
      | pass  |

    @TEST_APEX-23
    Examples: Recovery
      | value |
      | retry |
      | pass  |

  Scenario Outline: Validate separate payment
    Given the result is <value>

    @TEST_APEX-24
    Examples: Separate
      | value |
      | pass  |
